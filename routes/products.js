const express = require('express');
const { db } = require('../db');
const { requireAuth, requireRole, flash } = require('../middleware');
const { CATEGORIES, formatMoney } = require('../utils');
const payments = require('../payments');

const router = express.Router();

async function getProduct(productId) {
  return db.get(`
    SELECT
      p.*,
      u.name AS creator_name,
      u.email AS creator_email,
      (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id = p.id) AS avg_rating,
      (SELECT COUNT(*) FROM reviews r WHERE r.product_id = p.id) AS review_count,
      (SELECT COUNT(*) FROM order_items oi WHERE oi.product_id = p.id) AS sales_count
    FROM products p
    JOIN users u ON u.id = p.creator_id
    WHERE p.id = $1
  `, [productId]);
}

async function hasPurchased(productId, userId) {
  const row = await db.get(`
    SELECT 1
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE oi.product_id = $1 AND o.buyer_id = $2 AND o.status = 'completed'
    LIMIT 1
  `, [productId, userId]);
  return Boolean(row);
}

async function getCoupon(code, creatorId) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!normalized) return null;
  return db.get(`
    SELECT *
    FROM coupons
    WHERE code = $1 AND active = 1 AND (creator_id IS NULL OR creator_id = $2)
    LIMIT 1
  `, [normalized, creatorId]);
}

function calculateDiscount(subtotalCents, percentOff) {
  return Math.min(subtotalCents, Math.round(subtotalCents * Number(percentOff) / 100));
}

function canViewProduct(product, user) {
  return product && (product.status === 'live' || user?.role === 'admin' || Number(product.creator_id) === Number(user?.id));
}

router.get('/products', requireAuth, async (req, res, next) => {
  try {
    const category = String(req.query.category || 'All');
    const q = String(req.query.q || '').trim();
    const conditions = ["p.status = 'live'"];
    const params = [];

    if (category !== 'All' && CATEGORIES.includes(category)) {
      params.push(category);
      conditions.push(`p.category = $${params.length}`);
    }
    if (q) {
      const like = `%${q}%`;
      params.push(like, like, like);
      conditions.push(`(p.title LIKE $${params.length - 2} OR p.description LIKE $${params.length - 1} OR u.name LIKE $${params.length})`);
    }

    const products = await db.all(`
      SELECT
        p.id,
        p.title,
        p.description,
        p.price_cents,
        p.category,
        p.created_at,
        u.name AS creator_name,
        (SELECT AVG(r.rating) FROM reviews r WHERE r.product_id = p.id) AS avg_rating,
        (SELECT COUNT(*) FROM reviews r WHERE r.product_id = p.id) AS review_count,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.product_id = p.id) AS sales_count
      FROM products p
      JOIN users u ON u.id = p.creator_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY p.created_at DESC, p.id DESC
    `, params);

    const categories = (await db.all(`
      SELECT DISTINCT category
      FROM products
      WHERE status = 'live'
      ORDER BY category
    `)).map((row) => row.category);

    res.render('products/index', {
      title: 'Browse Products',
      products,
      categories,
      filters: { category, q }
    });
  } catch (error) {
    next(error);
  }
});

router.get('/products/:id', requireAuth, async (req, res, next) => {
  try {
    const product = await getProduct(Number(req.params.id));
    if (!canViewProduct(product, req.user)) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/products');
    }

    const reviews = await db.all(`
      SELECT r.id, r.rating, r.comment, r.created_at, u.name AS user_name
      FROM reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.product_id = $1
      ORDER BY r.created_at DESC
    `, [product.id]);

    const purchased = await hasPurchased(product.id, req.user.id);
    const userReview = req.user.role === 'buyer'
      ? await db.get('SELECT * FROM reviews WHERE product_id = $1 AND user_id = $2', [product.id, req.user.id])
      : null;

    res.render('products/show', {
      title: product.title,
      product,
      reviews,
      purchased,
      userReview,
      formatMoney
    });
  } catch (error) {
    next(error);
  }
});

router.get('/products/:id/checkout', requireAuth, requireRole('buyer'), async (req, res, next) => {
  try {
    const product = await getProduct(Number(req.params.id));
    if (!product || product.status !== 'live') {
      flash(req, 'error', 'This product is not available.');
      return res.redirect('/products');
    }
    if (await hasPurchased(product.id, req.user.id)) {
      flash(req, 'info', 'You already own this product. Open My Library to download it.');
      return res.redirect('/library');
    }

    const requestedCoupon = String(req.query.coupon || '').trim();
    const coupon = await getCoupon(requestedCoupon, product.creator_id);
    const discountCents = coupon ? calculateDiscount(product.price_cents, coupon.percent_off) : 0;
    const totalCents = product.price_cents - discountCents;

    const paymentProviders = payments.availableProviders();
    res.render('checkout', {
      title: `Checkout: ${product.title}`,
      product,
      coupon,
      requestedCoupon,
      couponError: requestedCoupon && !coupon ? 'Coupon code is invalid or not available for this product.' : null,
      discountCents,
      totalCents,
      paymentProviders,
      defaultProvider: paymentProviders[0]?.id || '',
      abaPaymentOptions: payments.abaPaymentOptions(),
      defaultAbaPaymentOption: '',
      formatMoney
    });
  } catch (error) {
    next(error);
  }
});

router.post('/products/:id/purchase', requireAuth, requireRole('buyer'), async (req, res, next) => {
  let checkout = null;
  try {
    const productId = Number(req.params.id);
    const product = await getProduct(productId);

    if (!product || product.status !== 'live') {
      flash(req, 'error', 'This product is not available.');
      return res.redirect('/products');
    }
    if (await hasPurchased(productId, req.user.id)) {
      flash(req, 'info', 'You already own this product.');
      return res.redirect('/library');
    }

    const couponCode = String(req.body.couponCode || '').trim().toUpperCase();
    const coupon = await getCoupon(couponCode, product.creator_id);
    if (couponCode && !coupon) {
      flash(req, 'error', 'Coupon code is invalid or not available for this product.');
      return res.redirect(`/products/${productId}/checkout?coupon=${encodeURIComponent(couponCode)}`);
    }

    const discountCents = coupon ? calculateDiscount(product.price_cents, coupon.percent_off) : 0;
    const totalCents = product.price_cents - discountCents;
    const provider = String(req.body.paymentProvider || payments.defaultProviderId() || '');

    if (!payments.isProviderEnabled(provider)) {
      flash(req, 'error', 'The selected payment provider is not configured.');
      return res.redirect(`/products/${productId}/checkout${couponCode ? `?coupon=${encodeURIComponent(couponCode)}` : ''}`);
    }

    if (provider === 'manual') {
      const existing = await db.get(`
        SELECT token
        FROM pending_checkouts
        WHERE buyer_id = $1 AND product_id = $2 AND provider = 'manual' AND status IN ('created', 'pending')
        ORDER BY id DESC
        LIMIT 1
      `, [req.user.id, productId]);
      if (existing) return res.redirect(`/payments/manual/awaiting?checkout=${encodeURIComponent(existing.token)}`);
    }

    const paymentOption = provider === 'aba'
      ? payments.normalizeAbaPaymentOption(req.body.paymentOption)
      : provider === 'manual'
        ? 'cash'
        : null;
    checkout = await payments.createPendingCheckout({
      buyerId: req.user.id,
      product,
      coupon,
      discountCents,
      totalCents,
      provider,
      paymentOption
    });

    const result = await payments.createPaymentSession(checkout, {
      product,
      user: req.user,
      baseUrl: payments.getBaseUrl(req),
      paymentOption
    });

    if (result.type === 'redirect') return res.redirect(result.url);
    if (result.type === 'manual') {
      return res.redirect(`/payments/manual/awaiting?checkout=${encodeURIComponent(checkout.token)}`);
    }
    if (result.type === 'form') {
      return res.render('payment-form', {
        title: 'Redirecting to payment provider',
        action: result.action,
        fields: result.fields
      });
    }
    throw new Error('Unsupported payment provider response.');
  } catch (error) {
    if (checkout) await payments.cancelCheckoutByToken(checkout.token, { userId: req.user.id }).catch(() => {});
    flash(req, 'error', error.message || 'Could not start the payment session.');
    return res.redirect(`/products/${req.params.id}/checkout`);
  }
});

router.post('/products/:id/reviews', requireAuth, requireRole('buyer'), async (req, res, next) => {
  try {
    const productId = Number(req.params.id);
    const product = await getProduct(productId);
    const rating = Number.parseInt(req.body.rating, 10);
    const comment = String(req.body.comment || '').trim();

    if (!product || product.status !== 'live' || !(await hasPurchased(productId, req.user.id))) {
      flash(req, 'error', 'Only buyers who purchased this product can review it.');
      return res.redirect(`/products/${productId}`);
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      flash(req, 'error', 'Please choose a rating from 1 to 5 stars.');
      return res.redirect(`/products/${productId}#reviews`);
    }
    if (comment.length > 1000) {
      flash(req, 'error', 'Review comment is too long.');
      return res.redirect(`/products/${productId}#reviews`);
    }

    const existing = await db.get('SELECT id FROM reviews WHERE product_id = $1 AND user_id = $2', [productId, req.user.id]);
    if (existing) {
      await db.run('UPDATE reviews SET rating = $1, comment = $2 WHERE id = $3', [rating, comment, existing.id]);
      flash(req, 'success', 'Your review was updated.');
    } else {
      await db.run('INSERT INTO reviews (product_id, user_id, rating, comment) VALUES ($1, $2, $3, $4)', [productId, req.user.id, rating, comment]);
      flash(req, 'success', 'Thanks for your review.');
    }
    res.redirect(`/products/${productId}#reviews`);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
