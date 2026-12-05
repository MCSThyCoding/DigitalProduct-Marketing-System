const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('../db');
const { sendOtpEmail } = require('../mailer');
const { flash, requireAuth } = require('../middleware');
const { roleHome } = require('../utils');

const router = express.Router();

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function otpCodeHash(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function generateOtpCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

async function issueRegisterOtp(email, payload) {
  const code = generateOtpCode();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await db.run(`
    INSERT INTO email_otps (email, code_hash, purpose, payload, expires_at, attempts)
    VALUES ($1, $2, 'register', $3, $4, 0)
    ON CONFLICT(email, purpose) DO UPDATE SET
      code_hash = EXCLUDED.code_hash,
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      attempts = 0,
      created_at = NOW()
  `, [email, otpCodeHash(code), JSON.stringify(payload), expiresAt]);
  return code;
}

function setUserSession(req, res, next, user) {
  const userId = user.id;
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = userId;
    flash(req, 'success', `Welcome, ${user.name}.`);
    res.redirect(roleHome(user.role));
  });
}

router.get('/', (req, res) => {
  if (req.user) return res.redirect(roleHome(req.user.role));
  res.render('index', { title: 'Digital Products Marketplace' });
});

router.get('/login', (req, res) => res.redirect('/'));

router.post('/login', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = await db.get('SELECT * FROM users WHERE email = $1', [email]);

    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      flash(req, 'error', 'Invalid email or password.');
      return res.redirect('/');
    }

    if (user.status === 'banned') {
      flash(req, 'error', 'This account has been banned.');
      return res.redirect('/');
    }

    setUserSession(req, res, next, user);
  } catch (error) {
    next(error);
  }
});

router.get('/register', (req, res) => {
  if (req.user) return res.redirect(roleHome(req.user.role));
  res.render('register', { title: 'Create Account', values: {}, error: null });
});

router.post('/register', async (req, res, next) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirmPassword || '');
  const role = String(req.body.role || '');
  const values = { name, email, role };

  if (!name || !validEmail(email) || password.length < 8 || password !== confirmPassword || !['buyer', 'creator'].includes(role)) {
    return res.status(400).render('register', {
      title: 'Create Account',
      values,
      error: 'Please complete all fields, use a valid email, choose Buyer or Creator, and use a matching password of at least 8 characters.'
    });
  }

  try {
    const existing = await db.get('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) {
      return res.status(400).render('register', {
        title: 'Create Account',
        values,
        error: 'An account with that email already exists.'
      });
    }

    const payload = { name, passwordHash: bcrypt.hashSync(password, 10), role };
    const code = await issueRegisterOtp(email, payload);
    const result = await sendOtpEmail(email, code);
    res.render('verify-email', {
      title: 'Verify Email',
      email,
      error: result.delivered || result.devCode ? null : 'Could not send the verification email. Please try again later or contact the admin.',
      message: null,
      devCode: result.delivered ? null : result.devCode
    });
  } catch (error) {
    next(error);
  }
});

function renderVerify(req, res, { email, error = null, message = null, devCode = null }) {
  res.render('verify-email', { title: 'Verify Email', email, error, message, devCode });
}

router.get('/verify-email', (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!email) return res.redirect('/register');
  renderVerify(req, res, { email });
});

router.post('/verify-email', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const row = await db.get(`
      SELECT * FROM email_otps
      WHERE email = $1 AND purpose = 'register'
      ORDER BY id DESC
      LIMIT 1
    `, [email]);

    if (!row) return renderVerify(req, res, { email, error: 'No verification code found. Please register again.' });
    if (new Date(row.expires_at).getTime() < Date.now()) {
      await db.run('DELETE FROM email_otps WHERE id = $1', [row.id]);
      return renderVerify(req, res, { email, error: 'That code expired. Please resend a new one.' });
    }
    if (Number(row.attempts) >= 5) {
      await db.run('DELETE FROM email_otps WHERE id = $1', [row.id]);
      return renderVerify(req, res, { email, error: 'Too many attempts. Please register again.' });
    }
    if (otpCodeHash(code) !== row.code_hash) {
      await db.run('UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      return renderVerify(req, res, { email, error: 'Incorrect code. Please try again.' });
    }

    const payload = JSON.parse(row.payload || '{}');
    const existing = await db.get('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) {
      await db.run('DELETE FROM email_otps WHERE id = $1', [row.id]);
      return renderVerify(req, res, { email, error: 'An account with that email already exists.' });
    }

    const inserted = await db.get(`
      INSERT INTO users (name, email, password_hash, role, status)
      VALUES ($1, $2, $3, $4, 'active')
      RETURNING id
    `, [payload.name, email, payload.passwordHash, payload.role]);
    await db.run('DELETE FROM email_otps WHERE id = $1', [row.id]);

    const user = await db.get('SELECT id, name, email, role, status FROM users WHERE id = $1', [inserted.id]);
    setUserSession(req, res, next, user);
  } catch (error) {
    next(error);
  }
});

router.post('/resend-otp', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const row = await db.get(`
      SELECT payload FROM email_otps
      WHERE email = $1 AND purpose = 'register'
      ORDER BY id DESC
      LIMIT 1
    `, [email]);
    if (!row) return renderVerify(req, res, { email, error: 'No pending registration found. Please register again.' });

    const payload = JSON.parse(row.payload || '{}');
    const code = await issueRegisterOtp(email, payload);
    const result = await sendOtpEmail(email, code);
    renderVerify(req, res, {
      email,
      error: result.delivered || result.devCode ? null : 'Could not send the verification email. Please try again later or contact the admin.',
      message: result.delivered ? 'A new code was sent to your email.' : (result.devCode ? 'A new code was generated (dev mode).' : null),
      devCode: result.delivered ? null : result.devCode
    });
  } catch (error) {
    next(error);
  }
});

router.post('/logout', requireAuth, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect('/');
  });
});

module.exports = router;
