const express = require('express');
const cors = require('cors');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'YOUR_STRIPE_SECRET_KEY');
const twilio = require('twilio');
const axios = require('axios');

const app = express();
app.use(cors());
app.use(express.json());

// Twilio client
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID || 'YOUR_TWILIO_ACCOUNT_SID',
  process.env.TWILIO_AUTH_TOKEN || 'YOUR_TWILIO_AUTH_TOKEN'
);

const VAPI_API_KEY = process.env.VAPI_API_KEY || 'YOUR_VAPI_API_KEY';

// ─────────────────────────────────────────────
// AUTH (simple JWT-based)
// ─────────────────────────────────────────────
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const JWT_SECRET = process.env.JWT_SECRET || 'callcatch_secret_key';

// In-memory user store (replace with DB like Supabase/PostgreSQL in production)
const users = {};

app.post('/auth/register', async (req, res) => {
  const { email, password, businessName } = req.body;
  if (users[email]) return res.status(400).json({ error: 'User already exists' });
  const hashed = await bcrypt.hash(password, 10);
  users[email] = { email, password: hashed, businessName, plan: null, vapiAgentId: null };
  const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { email, businessName } });
});

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const user = users[email];
  if (!user) return res.status(400).json({ error: 'User not found' });
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) return res.status(400).json({ error: 'Invalid password' });
  const token = jwt.sign({ email }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, user: { email, businessName: user.businessName, plan: user.plan } });
});

const authMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
};

// ─────────────────────────────────────────────
// STRIPE SUBSCRIPTIONS
// ─────────────────────────────────────────────

// Create Stripe products on startup
let monthlyPriceId = null;
let yearlyPriceId = null;

async function setupStripeProducts() {
  try {
    // Monthly plan - $24.99/month
    const monthlyProduct = await stripe.products.create({ name: 'CallCatch Monthly' });
    const monthlyPrice = await stripe.prices.create({
      product: monthlyProduct.id,
      unit_amount: 2499,
      currency: 'usd',
      recurring: { interval: 'month' },
    });
    monthlyPriceId = monthlyPrice.id;

    // Yearly plan - $199.99/year
    const yearlyProduct = await stripe.products.create({ name: 'CallCatch Yearly' });
    const yearlyPrice = await stripe.prices.create({
      product: yearlyProduct.id,
      unit_amount: 19999,
      currency: 'usd',
      recurring: { interval: 'year' },
    });
    yearlyPriceId = yearlyPrice.id;

    console.log('Stripe products created:', { monthlyPriceId, yearlyPriceId });
  } catch (err) {
    console.error('Stripe setup error:', err.message);
  }
}

app.post('/stripe/create-subscription', authMiddleware, async (req, res) => {
  const { plan, paymentMethodId } = req.body;
  const user = users[req.user.email];
  try {
    const customer = await stripe.customers.create({
      email: req.user.email,
      payment_method: paymentMethodId,
      invoice_settings: { default_payment_method: paymentMethodId },
    });

    const priceId = plan === 'yearly' ? yearlyPriceId : monthlyPriceId;
    const subscription = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: priceId }],
      expand: ['latest_invoice.payment_intent'],
    });

    user.plan = plan;
    user.stripeCustomerId = customer.id;
    user.subscriptionId = subscription.id;

    res.json({ subscriptionId: subscription.id, status: subscription.status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// VAPI - AI RECEPTIONIST SETUP
// ─────────────────────────────────────────────

app.post('/vapi/create-agent', authMiddleware, async (req, res) => {
  const { businessName, businessInfo, greeting } = req.body;
  const user = users[req.user.email];

  try {
    const response = await axios.post(
      'https://api.vapi.ai/assistant',
      {
        name: `${businessName} AI Receptionist`,
        firstMessage: greeting || `Thank you for calling ${businessName}. How can I help you today?`,
        model: {
          provider: 'openai',
          model: 'gpt-4',
          messages: [
            {
              role: 'system',
              content: `You are a professional AI receptionist for ${businessName}. ${businessInfo}. 
              Your job is to: 
              1. Greet callers warmly
              2. Understand what they need
              3. Book appointments if requested
              4. Answer questions about the business
              5. Take messages if needed
              Always be professional, friendly, and helpful.`,
            },
          ],
        },
        voice: {
          provider: 'elevenlabs',
          voiceId: 'rachel',
        },
      },
      { headers: { Authorization: `Bearer ${VAPI_API_KEY}` } }
    );

    user.vapiAgentId = response.data.id;
    res.json({ agentId: response.data.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// TWILIO - PHONE NUMBER
// ─────────────────────────────────────────────

app.post('/twilio/buy-number', authMiddleware, async (req, res) => {
  const { areaCode } = req.body;
  const user = users[req.user.email];

  try {
    // Search for available numbers
    const available = await twilioClient.availablePhoneNumbers('US').local.list({
      areaCode: areaCode || '416',
      limit: 1,
    });

    if (!available.length) return res.status(404).json({ error: 'No numbers available' });

    // Purchase the number
    const purchased = await twilioClient.incomingPhoneNumbers.create({
      phoneNumber: available[0].phoneNumber,
      voiceUrl: `${process.env.SERVER_URL || 'YOUR_SERVER_URL'}/twilio/incoming-call/${req.user.email}`,
    });

    user.twilioPhone = purchased.phoneNumber;
    res.json({ phoneNumber: purchased.phoneNumber });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Handle incoming calls - forward to Vapi
app.post('/twilio/incoming-call/:email', async (req, res) => {
  const user = users[req.params.email];
  const twiml = new twilio.twiml.VoiceResponse();

  if (user?.vapiAgentId) {
    twiml.connect().stream({
      url: `wss://api.vapi.ai/call/phone?assistantId=${user.vapiAgentId}&token=${VAPI_API_KEY}`,
    });
  } else {
    twiml.say('Thank you for calling. Please leave a message after the beep.');
    twiml.record({ maxLength: 60 });
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// ─────────────────────────────────────────────
// CALL LOGS
// ─────────────────────────────────────────────

app.get('/calls', authMiddleware, async (req, res) => {
  const user = users[req.user.email];
  if (!user?.twilioPhone) return res.json([]);

  try {
    const calls = await twilioClient.calls.list({ to: user.twilioPhone, limit: 50 });
    res.json(calls.map(c => ({
      id: c.sid,
      from: c.from,
      duration: c.duration,
      status: c.status,
      date: c.dateCreated,
    })));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────
// USER PROFILE
// ─────────────────────────────────────────────

app.get('/profile', authMiddleware, (req, res) => {
  const user = users[req.user.email];
  res.json({
    email: user.email,
    businessName: user.businessName,
    plan: user.plan,
    phoneNumber: user.twilioPhone,
    agentId: user.vapiAgentId,
  });
});

app.put('/profile', authMiddleware, (req, res) => {
  const user = users[req.user.email];
  const { businessName, businessInfo, greeting } = req.body;
  if (businessName) user.businessName = businessName;
  if (businessInfo) user.businessInfo = businessInfo;
  if (greeting) user.greeting = greeting;
  res.json({ success: true });
});

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`CallCatch backend running on port ${PORT}`);
  await setupStripeProducts();
});
