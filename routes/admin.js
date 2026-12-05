const express = require('express');
const { db } = require('../db');
const payments = require('../payments');
const { deleteStoredFile } = require('../upload');
const { requireRole, flash } = require('../middleware');
const { formatMoney } = require('../utils');

const router = express.Router();

async function productFilePathsForUser(userId) {
  const rows = await db.all('SELECT file_path FROM products WHERE creator_id = $1', [userId]);
  return rows.map((row) => row.file_path).filter(Boolean);
}

router.get('/admin', requireRole('admin'), async (req, res, next) => {
  try {
    const stats = {
      users: (await db.get('SELECT COUNT(*) AS count FROM users')).count,
      products: (await db.get("SELECT COUNT(*) AS count FROM products WHERE status != 'removed'")).count,
      pendingProducts: (await db.get("SELECT COUNT(*) AS count FROM products WHERE status = 'pending'")).count,
      orders: (await db.get('SELECT COUNT(*) AS count FROM order_items')).count,
      revenue: (await db.get("SELECT COALESCE(SUM(total_cents), 0) AS total FROM orders WHERE status = 'completed'")).total
    };

    const users = await db.all(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.role,
        u.status,
        u.created_at,
        (SELECT COUNT(*) FROM products p WHERE p.creator_id = u.id AND p.status != 'removed') AS product_count,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.creator_id = u.id) AS sales_count
      FROM users u
      ORDER BY u.created_at DESC, u.id DESC
    `);

    const products = await db.all(`
      SELECT
        p.id,
        p.title,
        p.category,
        p.price_cents,
        p.status,
        p.created_at,
        u.name AS creator_name,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.product_id = p.id) AS sales_count,
        (SELECT COALESCE(SUM(oi.price_cents), 0) FROM order_items oi WHERE oi.product_id = p.id) AS earnings_cents
      FROM products p
      JOIN users u ON u.id = p.creator_id
      ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'live' THEN 1 ELSE 2 END, p.created_at DESC
    `);

    const manualPayments = await db.all(`
      SELECT
        pc.id,
        pc.token,
        pc.total_cents,
        pc.payment_option,
        pc.provider_ref,
        pc.created_at,
        u.name AS buyer_name,
        u.email AS buyer_email,
        p.title AS product_title,
        p.id AS product_id
      FROM pending_checkouts pc
      JOIN users u ON u.id = pc.buyer_id
      JOIN products p ON p.id = pc.product_id
      WHERE pc.provider = 'manual' AND pc.status = 'pending'
      ORDER BY pc.created_at DESC, pc.id DESC
    `);

    res.render('admin/dashboard', {
      title: 'Admin Panel',
      stats,
      users,
      products,
      manualPayments,
      formatMoney
    });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/users/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const account = await db.get(`
      SELECT id, name, email, role, status, created_at
      FROM users
      WHERE id = $1
    `, [Number(req.params.id)]);

    if (!account) {
      flash(req, 'error', 'User not found.');
      return res.redirect('/admin');
    }

    const products = await db.all(`
      SELECT
        p.id,
        p.title,
        p.category,
        p.price_cents,
        p.status,
        p.original_filename,
        p.created_at,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.product_id = p.id) AS sales_count,
        (SELECT COALESCE(SUM(oi.price_cents), 0) FROM order_items oi WHERE oi.product_id = p.id) AS earnings_cents
      FROM products p
      WHERE p.creator_id = $1
      ORDER BY p.created_at DESC, p.id DESC
    `, [account.id]);

    const sales = await db.all(`
      SELECT
        oi.id,
        oi.product_title,
        oi.price_cents,
        oi.created_at,
        o.order_number,
        buyer.name AS buyer_name,
        buyer.email AS buyer_email
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      JOIN users buyer ON buyer.id = o.buyer_id
      WHERE oi.creator_id = $1 AND o.status = 'completed'
      ORDER BY oi.created_at DESC, oi.id DESC
    `, [account.id]);

    const purchases = await db.all(`
      SELECT
        o.id,
        o.order_number,
        o.created_at,
        o.coupon_code,
        o.subtotal_cents,
        o.discount_cents,
        o.total_cents,
        o.payment_provider,
        o.payment_ref,
        o.status,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
        (SELECT STRING_AGG(oi.product_title, ', ') FROM order_items oi WHERE oi.order_id = o.id) AS product_titles
      FROM orders o
      WHERE o.buyer_id = $1
      ORDER BY o.created_at DESC, o.id DESC
    `, [account.id]);

    const reviews = await db.all(`
      SELECT
        r.id,
        r.rating,
        r.comment,
        r.created_at,
        p.title AS product_title
      FROM reviews r
      JOIN products p ON p.id = r.product_id
      WHERE r.user_id = $1
      ORDER BY r.created_at DESC, r.id DESC
    `, [account.id]);

    const coupons = await db.all(`
      SELECT id, code, percent_off, active, created_at
      FROM coupons
      WHERE creator_id = $1
      ORDER BY created_at DESC, id DESC
    `, [account.id]);

    const stats = {
      products: products.length,
      liveProducts: products.filter((product) => product.status === 'live').length,
      pendingProducts: products.filter((product) => product.status === 'pending').length,
      itemsSold: sales.length,
      grossEarnings: sales.reduce((sum, sale) => sum + sale.price_cents, 0),
      purchases: purchases.length,
      totalSpent: purchases.filter((order) => order.status === 'completed').reduce((sum, order) => sum + order.total_cents, 0),
      reviews: reviews.length,
      coupons: coupons.length
    };

    res.render('admin/user-detail', {
      title: `${account.name} · Admin`,
      account,
      stats,
      products,
      sales,
      purchases,
      reviews,
      coupons
    });
  } catch (error) {
    next(error);
  }
});

router.post('/admin/users/:id/toggle-status', requireRole('admin'), async (req, res, next) => {
  try {
    const target = await db.get('SELECT * FROM users WHERE id = $1', [Number(req.params.id)]);
    if (!target) {
      flash(req, 'error', 'User not found.');
      return res.redirect('/admin');
    }
    if (Number(target.id) === Number(req.user.id) || target.role === 'admin') {
      flash(req, 'error', 'Admin accounts cannot be banned from this panel.');
      return res.redirect('/admin');
    }

    const nextStatus = target.status === 'banned' ? 'active' : 'banned';
    await db.run('UPDATE users SET status = $1 WHERE id = $2', [nextStatus, target.id]);
    flash(req, 'success', `${target.name} is now ${nextStatus}.`);
    res.redirect(req.body.redirectTo === 'detail' ? `/admin/users/${target.id}` : '/admin');
  } catch (error) {
    next(error);
  }
});

router.post('/admin/products/:id/approve', requireRole('admin'), async (req, res, next) => {
  try {
    const product = await db.get('SELECT * FROM products WHERE id = $1', [Number(req.params.id)]);
    if (!product) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/admin');
    }
    await db.run(`UPDATE products SET status = 'live', updated_at = NOW() WHERE id = $1`, [product.id]);
    flash(req, 'success', `${product.title} is now live.`);
    res.redirect('/admin');
  } catch (error) {
    next(error);
  }
});

router.post('/admin/products/:id/remove', requireRole('admin'), async (req, res, next) => {
  try {
    const product = await db.get('SELECT * FROM products WHERE id = $1', [Number(req.params.id)]);
    if (!product) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/admin');
    }
    await db.run(`UPDATE products SET status = 'removed', updated_at = NOW() WHERE id = $1`, [product.id]);
    flash(req, 'success', `${product.title} was removed.`);
    res.redirect('/admin');
  } catch (error) {
    next(error);
  }
});

router.post('/admin/manual-payments/:id/approve', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await payments.approveManualCheckout(Number(req.params.id));
    if (result.ok) {
      flash(req, 'success', result.alreadyCompleted ? 'Manual payment was already completed.' : 'Manual payment approved. The buyer can now download the product.');
    } else {
      flash(req, 'error', result.error || 'Could not approve this manual payment.');
    }
    res.redirect('/admin');
  } catch (error) {
    next(error);
  }
});

router.post('/admin/manual-payments/:id/reject', requireRole('admin'), async (req, res, next) => {
  try {
    const checkout = await payments.rejectManualCheckout(Number(req.params.id));
    if (checkout) {
      flash(req, 'success', 'Manual payment request rejected. No order was created.');
    } else {
      flash(req, 'error', 'Manual payment request not found.');
    }
    res.redirect('/admin');
  } catch (error) {
    next(error);
  }
});

router.post('/admin/users/:id/delete', requireRole('admin'), async (req, res, next) => {
  try {
    const target = await db.get('SELECT * FROM users WHERE id = $1', [Number(req.params.id)]);
    if (!target) {
      flash(req, 'error', 'User not found.');
      return res.redirect('/admin');
    }
    if (Number(target.id) === Number(req.user.id)) {
      flash(req, 'error', 'You cannot delete your own admin account.');
      return res.redirect('/admin');
    }
    if (target.role === 'admin') {
      flash(req, 'error', 'Admin accounts cannot be deleted from this panel.');
      return res.redirect('/admin');
    }

    const filePaths = await productFilePathsForUser(target.id);
    await db.tx(async (t) => {
      await t.run('DELETE FROM users WHERE id = $1', [target.id]);
    });

    await Promise.all(filePaths.map((filePath) => deleteStoredFile(filePath).catch(() => {})));
    flash(req, 'success', `${target.name} (${target.email}) was deleted. Related products, orders, reviews, coupons, and pending checkouts were removed.`);
    res.redirect('/admin');
  } catch (error) {
    next(error);
  }
});

module.exports = router;
