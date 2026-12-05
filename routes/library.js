const express = require('express');
const path = require('path');
const fs = require('fs');
const { db } = require('../db');
const { requireAuth } = require('../middleware');
const { UPLOAD_DIR } = require('../upload');

const router = express.Router();
const ROOT_DIR = path.join(__dirname, '..');

router.get('/library', requireAuth, async (req, res, next) => {
  try {
    const items = await db.all(`
      SELECT
        oi.id,
        oi.product_id,
        oi.product_title,
        oi.original_filename,
        oi.file_size,
        oi.price_cents,
        oi.created_at AS purchased_at,
        o.order_number,
        o.created_at AS order_date,
        p.status AS product_status,
        u.name AS creator_name,
        r.rating AS user_rating,
        r.comment AS user_review
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN products p ON p.id = oi.product_id
      LEFT JOIN users u ON u.id = oi.creator_id
      LEFT JOIN reviews r ON r.product_id = oi.product_id AND r.user_id = o.buyer_id
      WHERE o.buyer_id = $1 AND o.status = 'completed'
      ORDER BY o.created_at DESC, oi.id DESC
    `, [req.user.id]);

    res.render('library', {
      title: 'My Library',
      items,
      user: req.user
    });
  } catch (error) {
    next(error);
  }
});

router.get('/library/:itemId/download', requireAuth, async (req, res, next) => {
  try {
    const itemId = Number(req.params.itemId);
    const item = await db.get(`
      SELECT oi.*, o.buyer_id, o.status AS order_status
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.id = $1
    `, [itemId]);

    if (!item || item.order_status !== 'completed' || (item.buyer_id !== req.user.id && req.user.role !== 'admin')) {
      return res.status(403).send('You do not have access to this download.');
    }

    if (/^https?:\/\//.test(item.file_path)) {
      const upstream = await fetch(item.file_path);
      if (!upstream.ok) return res.status(404).send('Download file is unavailable.');
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${String(item.original_filename).replace(/"/g, '')}"`);
      const buffer = Buffer.from(await upstream.arrayBuffer());
      return res.send(buffer);
    }

    const filePath = path.resolve(ROOT_DIR, item.file_path);
    const uploadRoot = path.resolve(UPLOAD_DIR);
    if (!filePath.startsWith(uploadRoot + path.sep) || !fs.existsSync(filePath)) {
      return res.status(404).send('Download file is unavailable.');
    }

    res.download(filePath, item.original_filename);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
