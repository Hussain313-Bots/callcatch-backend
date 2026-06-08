const express = require('express');
const cors = require('cors');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const app = express();
app.use(cors());
app.use(express.json());

const VAPI_API_KEY = process.env.VAPI_API_KEY || 'YOUR_VAPI_API_KEY';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'YOUR_STRIPE_SECRET_KEY';
const JWT_SECRET = process.env.JWT_SECRET || 'nevermiss_secret';

// In-memory store (replace with DB in production)
const users = {};

// ─── AUTH ─────────────────────────────────────
app.post('/auth/register', async (req, res) => {
  try {
    const { email, password, businessName } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (users[email]) return res.status(400).json({ error: 'Account already exists' });
    const hashed = await bcrypt.hash(password, 10);
    users[email] = { email, password: hashed, businessName: businessName || 'My Business', plan: null, vapiAgentId: null, vapiPhoneId: null };
    const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { email, businessName: users[email].businessName } });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = users[email];
    if (!user) return res.status(400).json({ error: 'Account not found' });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).json({ error: 'Wrong password' });
    const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { email, businessName: user.businessName, plan: user.plan } });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

const auth = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// ─── PROFILE ──────────────────────────────────
app.get('/profile', auth, (req, res) => {
  const user = users[req.user.email];
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({
    email: user.email,
    businessName: user.businessName,
    plan: user.plan,
    vapiAgentId: user.vapiAgentId,
    vapiPhoneId: user.vapiPhoneId,
    receptName: user.receptName,
    voice: user.voice,
    phoneNumber: user.phoneNumber,
  });
});

app.put('/profile', auth, (req, res) => {
  const user = users[req.user.email];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const { businessName, receptName, voice } = req.body;
  if (businessName) user.businessName = businessName;
  if (receptName) user.receptName = receptName;
  if (voice) user.voice = voice;
  res.json({ success: true });
});

// ─── VAPI AGENT ───────────────────────────────
app.post('/vapi/create-agent', auth, async (req, res) => {
  const user = users[req.user.email];
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { businessName, businessInfo, greeting, voice, receptName } = req.body;

  try {
    // Map voice name to Vapi voice ID
    const voiceMap = {
      'Iapetus': 'iapetus', 'Marin': 'marin', 'Sarah': 'sarah',
      'Coral': 'coral', 'Alloy': 'alloy', 'Echo': 'echo',
      'Jason': 'jason', 'Sage': 'sage',
    };
    const voiceId = voiceMap[voice] || 'alloy';

    // Model selection based on plan
    const modelMap = {
      'gemini-flash-2-0': { provider: 'google', model: 'gemini-2.0-flash' },
      'gpt-4o-mini': { provider: 'openai', model: 'gpt-4o-mini' },
      'gpt-4o': { provider: 'openai', model: 'gpt-4o' },
    };
    const selectedModel = modelMap[req.body.model] || modelMap['gpt-4o-mini'];

    // Store plan info
    user.plan = req.body.plan || 'pro';
    user.minuteLimit = req.body.minuteLimit || 500;
    user.minutesUsed = 0;

    const agentPayload = {
      name: `${businessName || user.businessName} Receptionist`,
      firstMessage: greeting || `Thank you for calling ${businessName || user.businessName}! How can I help you today?`,
      model: {
        provider: selectedModel.provider,
        model: selectedModel.model,
        messages: [
          {
            role: 'system',
            content: `You are ${receptName || 'an AI receptionist'} for ${businessName || user.businessName}.

${businessInfo ? `Business info: ${businessInfo}` : ''}

Your job:
1. Greet callers warmly and professionally
2. Understand what they need
3. Book appointments if requested
4. Answer questions about the business
5. Take messages for anything you cannot handle
6. Block spam calls by asking for name and purpose

Keep responses natural and conversational. Be helpful and friendly.
Always confirm caller name and contact info before ending the call.`,
          },
        ],
      },
      voice: {
        provider: 'openai',
        voiceId: voiceId,
      },
      endCallFunctionEnabled: true,
      recordingEnabled: true,
      transcriber: {
        provider: 'deepgram',
        model: 'nova-2',
        language: 'en',
      },
    };

    const response = await axios.post(
      'https://api.vapi.ai/assistant',
      agentPayload,
      {
        headers: {
          Authorization: `Bearer ${VAPI_API_KEY}`,
          'Content-Type': 'application/json',
        },
      }
    );

    user.vapiAgentId = response.data.id;
    user.receptName = receptName || 'Your Receptionist';
    user.voice = voice || 'Alloy';
    if (businessName) user.businessName = businessName;

    res.json({
      success: true,
      agentId: response.data.id,
      message: 'AI receptionist created successfully',
    });
  } catch (err) {
    console.error('Vapi error:', err.response?.data || err.message);
    res.status(400).json({
      error: err.response?.data?.message || 'Failed to create AI agent. Check your Vapi API key.',
    });
  }
});

// Get agent details
app.get('/vapi/agent', auth, async (req, res) => {
  const user = users[req.user.email];
  if (!user?.vapiAgentId) return res.json({ agent: null });
  try {
    const response = await axios.get(
      `https://api.vapi.ai/assistant/${user.vapiAgentId}`,
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}` } }
    );
    res.json({ agent: response.data });
  } catch (err) {
    res.status(400).json({ error: 'Failed to get agent' });
  }
});

// Update agent
app.put('/vapi/agent', auth, async (req, res) => {
  const user = users[req.user.email];
  if (!user?.vapiAgentId) return res.status(400).json({ error: 'No agent found' });
  try {
    const response = await axios.patch(
      `https://api.vapi.ai/assistant/${user.vapiAgentId}`,
      req.body,
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}`, 'Content-Type': 'application/json' } }
    );
    res.json({ success: true, agent: response.data });
  } catch (err) {
    res.status(400).json({ error: 'Failed to update agent' });
  }
});

// Buy phone number through Vapi
app.post('/vapi/buy-number', auth, async (req, res) => {
  const user = users[req.user.email];
  if (!user) return res.status(404).json({ error: 'User not found' });

  try {
    const { areaCode } = req.body;

    // Search for available numbers
    const searchRes = await axios.get(
      `https://api.vapi.ai/phone-number?areaCode=${areaCode || '416'}`,
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}` } }
    );

    const numbers = searchRes.data;
    if (!numbers || numbers.length === 0) {
      return res.status(404).json({ error: 'No numbers available in that area code' });
    }

    // Purchase first available number
    const purchaseRes = await axios.post(
      'https://api.vapi.ai/phone-number',
      {
        provider: 'twilio',
        number: numbers[0].phoneNumber,
        assistantId: user.vapiAgentId,
      },
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}`, 'Content-Type': 'application/json' } }
    );

    user.phoneNumber = purchaseRes.data.number;
    user.vapiPhoneId = purchaseRes.data.id;

    res.json({ success: true, phoneNumber: purchaseRes.data.number });
  } catch (err) {
    console.error('Phone number error:', err.response?.data || err.message);
    res.status(400).json({ error: 'Failed to purchase phone number' });
  }
});

// ─── CALLS ────────────────────────────────────
app.get('/calls', auth, async (req, res) => {
  const user = users[req.user.email];
  if (!user?.vapiAgentId) return res.json([]);

  try {
    const response = await axios.get(
      `https://api.vapi.ai/call?assistantId=${user.vapiAgentId}&limit=50`,
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}` } }
    );

    const calls = (response.data || []).map(call => ({
      id: call.id,
      from: call.customer?.number || 'Unknown',
      duration: Math.round((call.endedAt && call.startedAt)
        ? (new Date(call.endedAt) - new Date(call.startedAt)) / 1000
        : 0),
      status: call.status === 'ended' ? 'completed' : call.status,
      date: call.createdAt,
      summary: call.summary || null,
      transcript: call.transcript || null,
    }));

    res.json(calls);
  } catch (err) {
    console.error('Calls error:', err.response?.data || err.message);
    res.json([]);
  }
});

// Get single call details
app.get('/calls/:callId', auth, async (req, res) => {
  try {
    const response = await axios.get(
      `https://api.vapi.ai/call/${req.params.callId}`,
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}` } }
    );
    res.json(response.data);
  } catch (err) {
    res.status(400).json({ error: 'Call not found' });
  }
});

// ─── STRIPE ───────────────────────────────────
app.post('/stripe/create-checkout', auth, async (req, res) => {
  const { plan } = req.body;
  const user = users[req.user.email];

  try {
    const stripe = require('stripe')(STRIPE_SECRET_KEY);
    const prices = {
      monthly: 2499,
      yearly: 19999,
    };

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: { name: `NeverMiss ${plan === 'yearly' ? 'Yearly' : 'Monthly'} Plan` },
          unit_amount: prices[plan] || 2499,
          recurring: { interval: plan === 'yearly' ? 'year' : 'month' },
        },
        quantity: 1,
      }],
      mode: 'subscription',
      success_url: 'https://nevermiss.app/success',
      cancel_url: 'https://nevermiss.app/cancel',
      customer_email: user.email,
    });

    res.json({ url: session.url });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── HEALTH CHECK ─────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'NeverMiss backend running', version: '2.0' });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// ─── START ────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`NeverMiss backend running on port ${PORT}`);
});
