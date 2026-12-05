const express = require('express');
const { db } = require('../db');
const { requireRole, flash } = require('../middleware');
const { upload, validateUploadedFile, storeFile, deleteStoredFile } = require('../upload');
const { CATEGORIES, parseMoneyToCents } = require('../utils');

const router = express.Router();

function productValues(body = {}) {
  return {
    title: String(body.title || '').trim(),
    description: String(body.description || '').trim(),
    price: String(body.price || '').trim(),
    category: CATEGORIES.includes(body.category) ? body.category : 'Other'
  };
}

async function getOwnedProduct(req, res) {
  const product = await db.get('SELECT * FROM products WHERE id = $1', [Number(req.params.id)]);
  if (!product || Number(product.creator_id) !== Number(req.user.id) || product.status === 'removed') return null;
  return product;
}

router.get('/creator', requireRole('creator'), async (req, res, next) => {
  try {
    const stats = await db.get(`
      SELECT
        COUNT(oi.id) AS sales_count,
        COALESCE(SUM(oi.price_cents), 0) AS earnings_cents
      FROM order_items oi
      WHERE oi.creator_id = $1
    `, [req.user.id]);

    const productCount = (await db.get(`
      SELECT COUNT(*) AS count
      FROM products
      WHERE creator_id = $1 AND status != 'removed'
    `, [req.user.id])).count;

    const pendingCount = (await db.get(`
      SELECT COUNT(*) AS count
      FROM products
      WHERE creator_id = $1 AND status = 'pending'
    `, [req.user.id])).count;

    const products = await db.all(`
      SELECT
        p.*,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.product_id = p.id) AS sales_count,
        (SELECT COALESCE(SUM(oi.price_cents), 0) FROM order_items oi WHERE oi.product_id = p.id) AS earnings_cents
      FROM products p
      WHERE p.creator_id = $1 AND p.status != 'removed'
      ORDER BY p.created_at DESC, p.id DESC
    `, [req.user.id]);

    res.render('creator/dashboard', {
      title: 'Creator Dashboard',
      stats,
      productCount,
      pendingCount,
      products,
      categories: CATEGORIES
    });
  } catch (error) {
    next(error);
  }
});

router.get('/creator/products/new', requireRole('creator'), (req, res) => {
  res.render('creator/product-form', {
    title: 'Upload Product',
    product: null,
    values: { title: '', description: '', price: '', category: 'Other' },
    categories: CATEGORIES,
    error: null
  });
});

router.post('/creator/products', requireRole('creator'), upload.single('file'), validateUploadedFile, async (req, res, next) => {
  try {
    const values = productValues(req.body);
    const priceCents = parseMoneyToCents(values.price);

    if (req.fileValidationError || !req.file) {
      return res.status(400).render('creator/product-form', {
        title: 'Upload Product',
        product: null,
        values,
        categories: CATEGORIES,
        error: req.fileValidationError || 'Please choose a digital file to upload (PDF, ZIP, DOCX, PPTX, code, and more).'
      });
    }

    if (!values.title || !values.description || priceCents === null || priceCents <= 0) {
      return res.status(400).render('creator/product-form', {
        title: 'Upload Product',
        product: null,
        values,
        categories: CATEGORIES,
        error: 'Title, description, and a price greater than $0.00 are required.'
      });
    }

    const file = await storeFile(req.file);
    await db.run(`
      INSERT INTO products
        (creator_id, title, description, price_cents, category, file_path, original_filename, file_size, mime_type, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
    `, [
      req.user.id,
      values.title,
      values.description,
      priceCents,
      values.category,
      file.filePath,
      file.originalFilename,
      file.fileSize,
      file.mimeType
    ]);

    flash(req, 'success', 'Product submitted for review. It will appear in the marketplace after admin approval.');
    res.redirect('/creator');
  } catch (error) {
    next(error);
  }
});

router.get('/creator/products/:id/edit', requireRole('creator'), async (req, res, next) => {
  try {
    const product = await getOwnedProduct(req, res);
    if (!product) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/creator');
    }

    res.render('creator/product-form', {
      title: `Edit ${product.title}`,
      product,
      values: {
        title: product.title,
        description: product.description,
        price: (product.price_cents / 100).toFixed(2),
        category: product.category
      },
      categories: CATEGORIES,
      error: null
    });
  } catch (error) {
    next(error);
  }
});

router.post('/creator/products/:id', requireRole('creator'), upload.single('file'), validateUploadedFile, async (req, res, next) => {
  try {
    const product = await getOwnedProduct(req, res);
    if (!product) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/creator');
    }

    const values = productValues(req.body);
    const priceCents = parseMoneyToCents(values.price);

    if (req.fileValidationError) {
      return res.status(400).render('creator/product-form', {
        title: `Edit ${product.title}`,
        product,
        values,
        categories: CATEGORIES,
        error: req.fileValidationError
      });
    }

    if (!values.title || !values.description || priceCents === null || priceCents <= 0) {
      return res.status(400).render('creator/product-form', {
        title: `Edit ${product.title}`,
        product,
        values,
        categories: CATEGORIES,
        error: 'Title, description, and a price greater than $0.00 are required.'
      });
    }

    if (req.file) {
      const file = await storeFile(req.file);
      await db.run(`
        UPDATE products
        SET title = $1, description = $2, price_cents = $3, category = $4, file_path = $5, original_filename = $6, file_size = $7, mime_type = $8, updated_at = NOW()
        WHERE id = $9
      `, [values.title, values.description, priceCents, values.category, file.filePath, file.originalFilename, file.fileSize, file.mimeType, product.id]);
      if (product.file_path && product.file_path !== file.filePath) {
        await deleteStoredFile(product.file_path).catch(() => {});
      }
    } else {
      await db.run(`
        UPDATE products
        SET title = $1, description = $2, price_cents = $3, category = $4, updated_at = NOW()
        WHERE id = $5
      `, [values.title, values.description, priceCents, values.category, product.id]);
    }

    flash(req, 'success', 'Product updated.');
    res.redirect('/creator');
  } catch (error) {
    next(error);
  }
});

router.post('/creator/products/:id/delete', requireRole('creator'), async (req, res, next) => {
  try {
    const product = await getOwnedProduct(req, res);
    if (!product) {
      flash(req, 'error', 'Product not found.');
      return res.redirect('/creator');
    }

    await db.run(`UPDATE products SET status = 'removed', updated_at = NOW() WHERE id = $1`, [product.id]);
    flash(req, 'success', 'Product removed from the marketplace. Existing downloads remain available to buyers.');
    res.redirect('/creator');
  } catch (error) {
    next(error);
  }
});

router.get('/creator/coupons', requireRole('creator'), async (req, res, next) => {
  try {
    const coupons = await db.all(`
      SELECT *
      FROM coupons
      WHERE creator_id = $1
      ORDER BY created_at DESC, id DESC
    `, [req.user.id]);

    res.render('creator/coupons', {
      title: 'Coupon Codes',
      coupons,
      error: null
    });
  } catch (error) {
    next(error);
  }
});

router.post('/creator/coupons', requireRole('creator'), async (req, res, next) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase();
    const percentOff = Number.parseInt(req.body.percentOff, 10);

    if (!/^[A-Z0-9_-]{3,30}$/.test(code) || !Number.isInteger(percentOff) || percentOff < 1 || percentOff > 100) {
      flash(req, 'error', 'Coupon code must be 3-30 letters/numbers and discount must be 1-100%.');
      return res.redirect('/creator/coupons');
    }

    try {
      await db.run('INSERT INTO coupons (code, percent_off, creator_id, active) VALUES ($1, $2, $3, 1)', [code, percentOff, req.user.id]);
      flash(req, 'success', `Coupon ${code} created.`);
    } catch (error) {
      if (String(error.message).includes('duplicate key') || String(error.code) === '23505') {
        flash(req, 'error', 'That coupon code already exists.');
      } else {
        throw error;
      }
    }
    res.redirect('/creator/coupons');
  } catch (error) {
    next(error);
  }
});

router.post('/creator/coupons/:id/toggle', requireRole('creator'), async (req, res, next) => {
  try {
    const coupon = await db.get('SELECT * FROM coupons WHERE id = $1 AND creator_id = $2', [Number(req.params.id), req.user.id]);
    if (coupon) {
      await db.run('UPDATE coupons SET active = $1 WHERE id = $2', [coupon.active ? 0 : 1, coupon.id]);
    }
    res.redirect('/creator/coupons');
  } catch (error) {
    next(error);
  }
});

module.exports = router;
