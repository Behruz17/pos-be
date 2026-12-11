const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const db = require('./db');
const { authMiddleware, authorizeStoreAccess } = require('./middleware');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Настройка multer для загрузки файлов
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = 'uploads';
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  fileFilter: (req, file, cb) => {
    // Разрешаем только изображения
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Только изображения разрешены!'));
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024 // ограничение 5MB
  }
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Function to get the default warehouse ID
const getDefaultWarehouseId = async (conn) => {
  const [rows] = await conn.execute(
    'SELECT id FROM warehouses WHERE is_default = 1 AND is_active = 1 ORDER BY id LIMIT 1'
  );
  if (rows.length > 0) return rows[0].id;

  const [firstWarehouse] = await conn.execute(
    'SELECT id FROM warehouses WHERE is_active = 1 ORDER BY id LIMIT 1'
  );
  if (firstWarehouse.length > 0) {
    await conn.execute('UPDATE warehouses SET is_default = 1 WHERE id = ?', [firstWarehouse[0].id]);
    return firstWarehouse[0].id;
  }

  const [ins] = await conn.execute('INSERT INTO warehouses (name) VALUES (?)', ['Main Warehouse']);
  await conn.execute('UPDATE warehouses SET is_default = 1 WHERE id = ?', [ins.insertId]);
  return ins.insertId;
};

// Quantities may be fractional (e.g. 0.5 pcs), stored as DECIMAL(12,3) since migration 010
const roundQty = (n) => Math.round(Number(n) * 1000) / 1000;
const toQty = (v) => {
  const n = roundQty(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};

// Driver balance = all delivery costs (RECEIPT) minus all payments to the driver
const recalcDeliveryDriverBalance = async (conn, driverId) => {
  const [rows] = await conn.execute(
    `SELECT
      COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN sum ELSE 0 END), 0) as balance
     FROM delivery_operations
     WHERE delivery_driver_id = ?`,
    [driverId]
  );
  const balance = parseFloat(rows[0].balance);
  await conn.execute('UPDATE delivery_drivers SET balance = ? WHERE id = ?', [balance, driverId]);
  return balance;
};

// Helper function to generate a random token
const generateToken = () => {
  return crypto.randomBytes(32).toString('hex');
};

// API Routes

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { login, password } = req.body;

    // Validate input
    if (!login || !password) {
      return res.status(400).json({ error: 'Login and password are required' });
    }

    // Find active user by login (deleted users, status = 0, cannot log in)
    const [users] = await db.execute('SELECT id, login, name, role, password_hash FROM users WHERE login = ? AND status = 1', [login]);

    if (users.length === 0) {
      return res.status(401).json({ error: 'Invalid login or password' });
    }

    const user = users[0];

    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password_hash);

    if (!isValidPassword) {
      return res.status(401).json({ error: 'Invalid login or password' });
    }

    // Check if token already exists for this user
    let token;
    const [existingTokens] = await db.execute('SELECT token FROM tokens WHERE user_id = ?', [user.id]);

    if (existingTokens.length > 0) {
      // Return existing token (as per requirement: don't change if already exists)
      token = existingTokens[0].token;
    } else {
      // Generate new token
      token = generateToken();

      // Save token to database
      await db.execute('INSERT INTO tokens (user_id, token) VALUES (?, ?)', [user.id, token]);
    }

    res.json({
      token,
      user: {
        id: user.id,
        login: user.login,
        name: user.name,
        role: user.role
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/auth/logout
app.post('/api/auth/logout', authMiddleware, async (req, res) => {
  try {
    // Delete token from database
    await db.execute('DELETE FROM tokens WHERE user_id = ?', [req.user.id]);

    res.json({ message: 'ok' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/auth/me
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    res.json({
      id: req.user.id,
      login: req.user.login,
      name: req.user.name,
      role: req.user.role,
      store_id: req.user.store_id
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/auth/register
app.post('/api/auth/register', authMiddleware, async (req, res) => {
  try {
    // Check if the current user is an admin
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only administrators can create new users' });
    }

    const { login, password, name, role = 'USER', store_id } = req.body;

    // Validate required fields
    if (!login || !password) {
      return res.status(400).json({ error: 'Login and password are required' });
    }

    // For USER role, store_id is required
    if (role === 'USER' && !store_id) {
      return res.status(400).json({ error: 'Store ID is required for regular users' });
    }

    // Validate that store exists (if provided)
    if (store_id) {
      const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
      if (store.length === 0) {
        return res.status(400).json({ error: 'Store not found' });
      }
    }

    // Check if user already exists
    // (login is unique across all users, including deleted ones)
    const [existingUsers] = await db.execute('SELECT id, status FROM users WHERE login = ?', [login]);

    if (existingUsers.length > 0) {
      return res.status(400).json({
        error: existingUsers[0].status === 1
          ? 'User with this login already exists'
          : 'User with this login was deleted earlier. Choose another login'
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const [result] = await db.execute(
      'INSERT INTO users (login, name, role, password_hash, store_id) VALUES (?, ?, ?, ?, ?)',
      [login, name || null, role, hashedPassword, store_id || null]
    );

    // Get the newly created user with created_at
    const [newUser] = await db.execute(
      'SELECT id, login, name, role, store_id, created_at FROM users WHERE id = ?',
      [result.insertId]
    );

    res.status(201).json({
      ...newUser[0],
      message: 'User created successfully'
    });
  } catch (error) {
    console.error('User registration error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/users
app.get('/api/users', authMiddleware, async (req, res) => {
  try {
    // Check if the current user is an admin
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only administrators can view user list' });
    }

    const [rows] = await db.execute('SELECT id, login, name, role, store_id, created_at FROM users WHERE status = 1 ORDER BY created_at DESC');

    res.json(rows);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/users/:id
app.get('/api/users/:id', authMiddleware, async (req, res) => {
  try {
    // Check if the current user is an admin
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only administrators can view user details' });
    }

    const { id } = req.params;

    const [rows] = await db.execute('SELECT id, login, name, role, created_at FROM users WHERE id = ? AND status = 1', [id]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/users/:id
app.put('/api/users/:id', authMiddleware, async (req, res) => {
  try {
    // Check if the current user is an admin
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only administrators can update users' });
    }

    const { id } = req.params;
    const { login, name, role } = req.body;

    // Prevent changing own role to avoid admin lockout
    if (parseInt(id) === req.user.id && role && role !== req.user.role) {
      return res.status(400).json({ error: 'Administrators cannot change their own role' });
    }

    const [result] = await db.execute(
      'UPDATE users SET login = ?, name = ?, role = ? WHERE id = ? AND status = 1',
      [login, name || null, role, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const [updatedUser] = await db.execute('SELECT id, login, name, role, created_at FROM users WHERE id = ?', [id]);

    res.json({
      ...updatedUser[0],
      message: 'User updated successfully'
    });
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/users/:id
app.delete('/api/users/:id', authMiddleware, async (req, res) => {
  try {
    // Check if the current user is an admin
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only administrators can delete users' });
    }

    const { id } = req.params;

    // Prevent admin from deleting themselves
    if (parseInt(id) === req.user.id) {
      return res.status(400).json({ error: 'Administrators cannot delete themselves' });
    }

    // Soft delete: keep the user's sales, returns, receipts and stock history
    const [result] = await db.execute('UPDATE users SET status = 0 WHERE id = ? AND status = 1', [id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Revoke access immediately (tokens do not expire on their own)
    await db.execute('DELETE FROM tokens WHERE user_id = ?', [id]);

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Inventory Management Routes

// POST /api/products
app.post('/api/products', upload.single('image'), authMiddleware, async (req, res) => {
  try {
    const { name, manufacturer, product_code, notification_threshold } = req.body;
    // Обрабатываем изображение - может быть как URL, так и загруженный файл
    let image = null;
    if (req.file) {
      // Если файл загружен, используем путь к файлу
      image = `/uploads/${req.file.filename}`;
    } else if (req.body.image) {
      // Если передан URL в body, используем его
      image = req.body.image;
    }

    if (!name) {
      return res.status(400).json({ error: 'Product name is required' });
    }

    // product_code is optional for new products
    // if (!product_code) {
    //   return res.status(400).json({ error: 'Product code is required' });
    // }

    // Set default notification threshold to 10 if not provided
    const threshold = notification_threshold !== undefined ? parseInt(notification_threshold, 10) : 10;

    // Check if product_code already exists (only if product_code is provided)
    if (product_code) {
      // (code is unique across all products, including deleted ones)
      const [existingProduct] = await db.execute(
        'SELECT id, status FROM products WHERE product_code = ?',
        [product_code]
      );

      if (existingProduct.length > 0) {
        return res.status(400).json({
          error: existingProduct[0].status === 1
            ? 'Product code must be unique'
            : 'Product code belongs to a deleted product. Choose another code'
        });
      }
    }

    const [result] = await db.execute(
      'INSERT INTO products (name, manufacturer, product_code, image, notification_threshold) VALUES (?, ?, ?, ?, ?)',
      [name, manufacturer || null, product_code || null, image, threshold]
    );

    res.status(201).json({
      id: result.insertId,
      name,
      manufacturer,
      product_code,
      image,
      message: 'Product added successfully'
    });
  } catch (error) {
    console.error('Add product error:', error);
    // Handle duplicate entry error specifically
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: 'Product code must be unique' });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/products
app.get('/api/products', authMiddleware, async (req, res) => {
  try {
    // Get products with their last unit prices from sales, total stock, and purchase/selling prices
    const [rows] = await db.execute(
      `SELECT p.id, p.name, p.manufacturer, p.product_code, p.image, p.notification_threshold, p.created_at, `
      + `COALESCE(last_sale.last_unit_price, 0) as last_unit_price, `
      + `COALESCE(total_stock.total_quantity, 0) as total_stock, `
      + `COALESCE(prices.purchase_cost, 0) as purchase_cost, `
      + `COALESCE(prices.selling_price, 0) as selling_price, `
      // Priority: supplier's currency (source of truth) -> manual override on the product
      // (only meaningful when there is no supplier) -> 'yuan' fallback for products
      // without a supplier (previously incorrectly defaulted to 'somoni').
      + `COALESCE(sup.currency, p.currency, 'yuan') as currency, `
      + `sup.id as last_supplier_id, sup.name as last_supplier_name `
      + `FROM products p `
      + `LEFT JOIN (`
      + `SELECT si.product_id, si.unit_price as last_unit_price, `
      + `ROW_NUMBER() OVER (PARTITION BY si.product_id ORDER BY s.created_at DESC) as rn `
      + `FROM sale_items si `
      + `JOIN sales s ON si.sale_id = s.id `
      + `) last_sale ON p.id = last_sale.product_id AND last_sale.rn = 1 `
      + `LEFT JOIN (`
      + `SELECT product_id, SUM(total_pieces) as total_quantity `
      + `FROM warehouse_stock `
      + `GROUP BY product_id `
      + `) total_stock ON p.id = total_stock.product_id `
      + `LEFT JOIN (`
      + `SELECT sri.product_id, sri.purchase_cost, sri.selling_price, sr.supplier_id, `
      + `ROW_NUMBER() OVER (PARTITION BY sri.product_id ORDER BY sr.created_at DESC) as rn `
      + `FROM stock_receipt_items sri `
      + `JOIN stock_receipts sr ON sri.receipt_id = sr.id `
      + `) prices ON p.id = prices.product_id AND prices.rn = 1 `
      + `LEFT JOIN suppliers sup ON prices.supplier_id = sup.id `
      + `WHERE p.status = 1 `
      + `ORDER BY p.created_at DESC`
    );
    res.json(rows);
  } catch (error) {
    console.error('Get products error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/products/:id
app.put('/api/products/:id', upload.single('image'), authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, manufacturer, product_code, notification_threshold } = req.body;

    // Обрабатываем изображение - может быть как URL, так и загруженный файл
    let image = null;
    if (req.file) {
      // Если файл загружен, используем путь к файлу
      image = `/uploads/${req.file.filename}`;
    } else if (typeof req.body.image !== 'undefined' && req.body.image !== 'null' && req.body.image !== '') {
      // Если передан URL в body, используем его
      image = req.body.image;
    }

    // Получаем текущее изображение, если не передано новое
    if (image === null) {
      const [currentProduct] = await db.execute('SELECT image FROM products WHERE id = ?', [id]);
      if (currentProduct.length > 0) {
        image = currentProduct[0].image;
      }
    }

    // Check if product_code already exists for a different product
    if (product_code) {
      const [existingProduct] = await db.execute(
        'SELECT id FROM products WHERE product_code = ? AND id != ?',
        [product_code, id]
      );

      if (existingProduct.length > 0) {
        return res.status(400).json({ error: 'Product code must be unique' });
      }
    }

    // Prepare the update query based on whether notification_threshold is provided
    let updateQuery = 'UPDATE products SET name = ?, manufacturer = ?, product_code = ?, image = ?';
    let queryParams = [name, manufacturer || null, product_code || null, image, id];

    if (notification_threshold !== undefined) {
      updateQuery += ', notification_threshold = ?';
      queryParams = [name, manufacturer || null, product_code || null, image, parseInt(notification_threshold, 10), id];
    } else {
      queryParams = [name, manufacturer || null, product_code || null, image, id];
    }

    const [result] = await db.execute(updateQuery + ' WHERE id = ? AND status = 1', queryParams);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const [updatedProduct] = await db.execute('SELECT id, name, manufacturer, product_code, image, notification_threshold, created_at FROM products WHERE id = ?', [id]);

    res.json({
      ...updatedProduct[0],
      message: 'Product updated successfully'
    });
  } catch (error) {
    console.error('Update product error:', error);
    // Handle duplicate entry error specifically
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ error: 'Product code must be unique' });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/products/:id/currency
app.patch('/api/products/:id/currency', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { currency } = req.body;

    if (!['yuan', 'dollar', 'somoni'].includes(currency)) {
      return res.status(400).json({ error: 'Invalid currency. Must be yuan, dollar, or somoni' });
    }

    // Currency is only manually editable for products with no supplier — once a supplier
    // is attached (via a stock receipt), the supplier's currency is always the source of truth.
    const [supplierRows] = await db.execute(
      `SELECT sr.supplier_id FROM stock_receipt_items sri `
      + `JOIN stock_receipts sr ON sri.receipt_id = sr.id `
      + `WHERE sri.product_id = ? AND sr.supplier_id IS NOT NULL LIMIT 1`,
      [id]
    );

    if (supplierRows.length > 0) {
      return res.status(400).json({ error: 'У товара есть поставщик — валюта определяется поставщиком и не может быть изменена вручную' });
    }

    const [result] = await db.execute('UPDATE products SET currency = ? WHERE id = ?', [currency, id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    res.json({ id: Number(id), currency, message: 'Currency updated successfully' });
  } catch (error) {
    console.error('Update product currency error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/products/:id
app.delete('/api/products/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if product exists
    const [existingProduct] = await db.execute('SELECT id FROM products WHERE id = ? AND status = 1', [id]);

    if (existingProduct.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // A product that still has stock cannot be deleted (its stock would stay in totals but be hidden)
    const [stockCheck] = await db.execute(
      'SELECT COUNT(*) as count, COALESCE(SUM(total_pieces), 0) as pieces FROM warehouse_stock WHERE product_id = ? AND (total_pieces > 0 OR weight_kg > 0 OR volume_cbm > 0)',
      [id]
    );

    if (stockCheck[0].count > 0) {
      // Shown to the user as is on the products page
      return res.status(400).json({
        error: `Нельзя удалить: товар есть на складе (${Number(stockCheck[0].pieces)} шт.). Сначала спишите остаток со всех складов.`
      });
    }

    // Soft delete: receipts, sales and returns that include this product stay intact
    await db.execute('UPDATE products SET status = 0 WHERE id = ?', [id]);

    res.json({
      message: 'Product deleted successfully'
    });
  } catch (error) {
    console.error('Delete product error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Cost of one receipt item line in somoni:
//   landed_cost (with delivery) → purchase_cost converted by the receipt's own rates →
//   purchase_cost as is (old receipts without rates: the user already entered the cost there).
// Expects aliases sri (stock_receipt_items) and sr (stock_receipts).
const RECEIPT_ITEM_COST_SQL = `CASE
    WHEN sri.landed_cost IS NOT NULL THEN sri.landed_cost
    WHEN sri.purchase_cost IS NOT NULL AND sr.rate_to_usd > 0 AND sr.usd_to_somoni > 0
      THEN sri.purchase_cost / sr.rate_to_usd * sr.usd_to_somoni
    ELSE sri.purchase_cost
  END`;

// Cost of one receipt item line in US dollars (owner's decision 2026-12-12: "сделай как лучше").
// Receipts with both rates: landed cost (with delivery) ÷ usd_to_somoni, else price ÷ rate_to_usd.
// Older receipts have no somoni rate; their purchase_cost is in the supplier's currency:
//   dollar → as is; yuan → ÷ the receipt's own rate_to_usd if it looks real (3..15), else ÷ 6.6;
//   somoni → ÷ 9.35; no supplier (initial load, receipt #1) → treated as yuan, ÷ 6.6.
// 6.6 ¥ and 9.35 смн per $ are the rates of the latest receipts. No delivery for old receipts.
// Expects aliases sri, sr and sup (suppliers, LEFT JOIN on sr.supplier_id).
const OLD_YUAN_PER_USD = 6.6;
const OLD_SOMONI_PER_USD = 9.35;
const RECEIPT_ITEM_USD_SQL = `CASE
    WHEN COALESCE(sr.rate_to_usd, 0) > 0 AND COALESCE(sr.usd_to_somoni, 0) > 0 THEN
      COALESCE(sri.landed_cost / sr.usd_to_somoni, sri.purchase_cost / sr.rate_to_usd)
    WHEN sup.currency = 'dollar' THEN sri.purchase_cost
    WHEN sup.currency = 'somoni' THEN sri.purchase_cost / ${OLD_SOMONI_PER_USD}
    WHEN sup.currency = 'yuan' AND sr.rate_to_usd BETWEEN 3 AND 15 THEN sri.purchase_cost / sr.rate_to_usd
    ELSE sri.purchase_cost / ${OLD_YUAN_PER_USD}
  END`;

// Unit cost per product (somoni): weighted average over ALL receipts of the product.
// Columns: product_id, unit_cost. Receipt lines without cost are skipped.
const UNIT_COST_SQL = `
  SELECT product_id, SUM(cost_somoni * total_pieces) / SUM(total_pieces) AS unit_cost
  FROM (
    SELECT sri.product_id, sri.total_pieces, ${RECEIPT_ITEM_COST_SQL} AS cost_somoni
    FROM stock_receipt_items sri
    JOIN stock_receipts sr ON sr.id = sri.receipt_id
  ) c
  WHERE cost_somoni IS NOT NULL AND total_pieces > 0
  GROUP BY product_id`;

// product_id → unit cost (somoni), from UNIT_COST_SQL
const getUnitCostMap = async () => {
  const [rows] = await db.query(UNIT_COST_SQL);
  return new Map(rows.map((r) => [r.product_id, Number(r.unit_cost) || 0]));
};

// Retail debtor balances, one row per person as in GET /api/retail-debtors: a person is
// customer_name + phone + store (each debt creates its own retail_debtors row, payments go to
// the first one). bal = DEBT − (PAYMENT + RETURN). `extra` is " AND ..." conditions on rd.
const RETAIL_DEBTOR_BALANCES_SQL = (extra) => `
  SELECT rd.store_id,
    SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) -
    SUM(CASE WHEN ro.type IN ('PAYMENT', 'RETURN') THEN ro.amount ELSE 0 END) AS bal
  FROM retail_debtors rd JOIN retail_operations ro ON ro.retail_debtor_id = rd.id
  WHERE 1=1${extra}
  GROUP BY rd.customer_name, rd.phone, rd.store_id`;

// PROFIT RULES (owner's decision, 2026-12-12)
// "New" receipts are those with both rates set (from receipt #153, 2026-11-16 on): their cost is right.
// Older receipts store the purchase price in the supplier's currency without a rate, so their cost
// is unusable. For goods from old receipts the owner's rule is used instead, with
// P = the selling price from the old receipts (average by pieces):
//   sold at P or more → profit = amount − 75% of P (25% of P plus everything above P);
//   sold below P      → profit 0.
// A sale uses the new cost if the product already had a new receipt at the sale's time,
// otherwise the old rule. Returns are counted the same way, with a minus.
// COALESCE: old receipts have NULL rates, and NOT (NULL > 0 ...) would be NULL, not true
const NEW_RECEIPT_SQL = '(COALESCE(sr.rate_to_usd, 0) > 0 AND COALESCE(sr.usd_to_somoni, 0) > 0)';
const OLD_RULE_COST_SHARE = 0.75;

// { oldPrice: product_id → P, newCost: product_id → unit cost in somoni from new receipts }
const getProfitRules = async () => {
  const [[oldRows], [newRows]] = await Promise.all([
    db.query(
      `SELECT sri.product_id, SUM(sri.selling_price * sri.total_pieces) / SUM(sri.total_pieces) AS price
       FROM stock_receipt_items sri JOIN stock_receipts sr ON sr.id = sri.receipt_id
       WHERE NOT (${NEW_RECEIPT_SQL}) AND sri.selling_price > 0 AND sri.total_pieces > 0
       GROUP BY sri.product_id`
    ),
    db.query(
      `SELECT product_id, SUM(cost_somoni * total_pieces) / SUM(total_pieces) AS unit_cost
       FROM (
         SELECT sri.product_id, sri.total_pieces, ${RECEIPT_ITEM_COST_SQL} AS cost_somoni
         FROM stock_receipt_items sri JOIN stock_receipts sr ON sr.id = sri.receipt_id
         WHERE ${NEW_RECEIPT_SQL}
       ) c
       WHERE cost_somoni IS NOT NULL AND total_pieces > 0
       GROUP BY product_id`
    ),
  ]);
  return {
    oldPrice: new Map(oldRows.map((r) => [r.product_id, Number(r.price) || 0])),
    newCost: new Map(newRows.map((r) => [r.product_id, Number(r.unit_cost) || 0])),
  };
};

// Unit cost shown for a product: from new receipts, otherwise 75% of the old selling price
const ruleUnitCost = (rules, productId) => {
  if (rules.newCost.has(productId)) return rules.newCost.get(productId);
  if (rules.oldPrice.has(productId)) return rules.oldPrice.get(productId) * OLD_RULE_COST_SHARE;
  return undefined;
};

// Per product for a period: { qty, revenue, cost, profit, known } with sales minus returns.
// known = false → no cost for the product: its revenue is kept but cost and profit are 0.
// range = { start, end } (end exclusive, either may be null) or null for all time; storeId = null → all stores.
const getProfitByProduct = async (range, storeId, rules) => {
  const firstNewSql = `SELECT sri.product_id, MIN(sr.created_at) AS first_at
    FROM stock_receipt_items sri JOIN stock_receipts sr ON sr.id = sri.receipt_id
    WHERE ${NEW_RECEIPT_SQL} GROUP BY sri.product_id`;
  const lines = (items, head, idCol) => {
    const parts = [];
    const params = [];
    if (range && range.start) { parts.push(` AND ${head}.created_at >= ?`); params.push(range.start); }
    if (range && range.end) { parts.push(` AND ${head}.created_at < ?`); params.push(range.end); }
    if (storeId) { parts.push(` AND ${head}.store_id = ?`); params.push(storeId); }
    return db.query(
      `SELECT x.product_id, x.unit_price,
         (nr.first_at IS NOT NULL AND ${head}.created_at >= nr.first_at) AS is_new,
         SUM(x.quantity) AS qty, SUM(x.total_price) AS amount
       FROM ${items} x JOIN ${head === 's' ? 'sales' : 'returns'} ${head} ON ${head}.id = x.${idCol}
       LEFT JOIN (${firstNewSql}) nr ON nr.product_id = x.product_id
       WHERE 1=1${parts.join('')}
       GROUP BY x.product_id, x.unit_price, is_new`,
      params
    );
  };
  const [[soldRows], [returnedRows]] = await Promise.all([
    lines('sale_items', 's', 'sale_id'),
    lines('return_items', 'r', 'return_id'),
  ]);

  const result = new Map();
  const add = (row, sign) => {
    const pid = row.product_id;
    const qty = Number(row.qty) || 0;
    const amount = Number(row.amount) || 0;
    const price = Number(row.unit_price) || 0;
    const b = result.get(pid) || { qty: 0, revenue: 0, cost: 0, profit: 0, known: true };
    b.qty += sign * qty;
    b.revenue += sign * amount;

    const newCost = rules.newCost.get(pid);
    const oldPrice = rules.oldPrice.get(pid);
    let cost;
    if ((Number(row.is_new) && newCost !== undefined) || (oldPrice === undefined && newCost !== undefined)) {
      cost = qty * newCost;
    } else if (oldPrice !== undefined) {
      // Old rule: below the selling price there is no profit (cost = amount)
      cost = price >= oldPrice - 0.005 ? qty * oldPrice * OLD_RULE_COST_SHARE : amount;
    } else {
      b.known = false;
      cost = 0;
    }
    b.cost += sign * cost;
    result.set(pid, b);
  };
  soldRows.forEach((r) => add(r, 1));
  returnedRows.forEach((r) => add(r, -1));
  for (const b of result.values()) {
    if (!b.known) b.cost = 0;
    b.profit = b.known ? b.revenue - b.cost : 0;
  }
  return result;
};

// Profit of a period, summed over products (see PROFIT RULES above).
// Products without a known cost are left out of revenue and cost, so profit % stays correct.
const getPeriodProfit = async (range, storeId, rules) => {
  const byProduct = await getProfitByProduct(range, storeId, rules);
  const profit = { revenue: 0, cost: 0, profit: 0, products_without_cost: 0 };
  for (const b of byProduct.values()) {
    if (!b.known) {
      if (b.qty !== 0) profit.products_without_cost += 1;
      continue;
    }
    profit.revenue += b.revenue;
    profit.cost += b.cost;
  }
  profit.profit = profit.revenue - profit.cost;
  return profit;
};

// GET /api/products/statistics?from=YYYY-MM-DD&to=YYYY-MM-DD
// Per-product stats for a period: received, sold, returned, revenue, profit. Stock is current.
// Without from/to — all time. Admin only (shows purchase cost and profit).
//
// Cost and profit follow PROFIT RULES (see getProfitByProduct), the same as the statistics overview.
// unit_cost: from new receipts, otherwise 75% of the old selling price. No cost → null ("—").
app.get('/api/products/statistics', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Access denied' });
    }

    const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const from = isDate(req.query.from) ? req.query.from : null;
    const to = isDate(req.query.to) ? req.query.to : null;

    // `to` is inclusive: everything before the start of the next day
    const period = (col) => {
      const parts = [];
      const params = [];
      if (from) { parts.push(`${col} >= ?`); params.push(from); }
      if (to) { parts.push(`${col} < DATE_ADD(?, INTERVAL 1 DAY)`); params.push(to); }
      return { where: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
    };
    const rcp = period('sr.created_at');
    const sal = period('s.created_at');
    const ret = period('r.created_at');

    const [rows] = await db.query(
      `SELECT p.id, p.name, p.product_code, p.image, p.status,
         COALESCE(st.stock, 0) AS stock,
         COALESCE(rc.received, 0) AS received,
         COALESCE(sl.sold_qty, 0) AS sold_qty,
         COALESCE(sl.revenue, 0) AS revenue,
         COALESCE(rt.returned_qty, 0) AS returned_qty,
         COALESCE(rt.returned_amount, 0) AS returned_amount
       FROM products p
       LEFT JOIN (
         SELECT product_id, SUM(total_pieces) AS stock FROM warehouse_stock GROUP BY product_id
       ) st ON st.product_id = p.id
       LEFT JOIN (
         SELECT sri.product_id, SUM(sri.total_pieces) AS received
         FROM stock_receipt_items sri JOIN stock_receipts sr ON sr.id = sri.receipt_id
         ${rcp.where}
         GROUP BY sri.product_id
       ) rc ON rc.product_id = p.id
       LEFT JOIN (
         SELECT si.product_id, SUM(si.quantity) AS sold_qty, SUM(si.total_price) AS revenue
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         ${sal.where}
         GROUP BY si.product_id
       ) sl ON sl.product_id = p.id
       LEFT JOIN (
         SELECT ri.product_id, SUM(ri.quantity) AS returned_qty, SUM(ri.total_price) AS returned_amount
         FROM return_items ri JOIN returns r ON r.id = ri.return_id
         ${ret.where}
         GROUP BY ri.product_id
       ) rt ON rt.product_id = p.id
       WHERE p.status = 1 OR sl.sold_qty IS NOT NULL OR rc.received IS NOT NULL OR rt.returned_qty IS NOT NULL
       ORDER BY p.name`,
      [...rcp.params, ...sal.params, ...ret.params]
    );

    // Same period for the profit helper: end is the day after `to`
    const nextDay = (d) => {
      const t = new Date(`${d}T00:00:00Z`);
      t.setUTCDate(t.getUTCDate() + 1);
      return t.toISOString().slice(0, 10);
    };
    const rules = await getProfitRules();
    const profitByProduct = await getProfitByProduct(
      from || to ? { start: from, end: to ? nextDay(to) : null } : null,
      null,
      rules
    );

    const round2 = (n) => Math.round(n * 100) / 100;
    const round3 = (n) => Math.round(n * 1000) / 1000;

    const totals = { stock: 0, received: 0, sold_qty: 0, revenue: 0, cost: 0, profit: 0, products_without_cost: 0 };

    const items = rows.map((r) => {
      const soldQty = Number(r.sold_qty) - Number(r.returned_qty);
      const revenue = Number(r.revenue) - Number(r.returned_amount);
      const uc = ruleUnitCost(rules, r.id);
      const unitCost = uc === undefined ? null : uc;
      const pp = profitByProduct.get(r.id);
      // Nothing sold in the period → cost 0 if the product has a cost, else unknown
      const cost = pp ? (pp.known ? pp.cost : null) : (unitCost == null ? null : 0);
      const profit = cost == null ? null : revenue - cost;
      const profitPercent = cost && cost > 0 ? (profit / cost) * 100 : null;

      totals.stock += Number(r.stock);
      totals.received += Number(r.received);
      totals.sold_qty += soldQty;
      totals.revenue += revenue;
      if (cost == null) {
        // Profit totals cover only products with a known cost, so profit % stays correct
        if (soldQty !== 0) totals.products_without_cost += 1;
      } else {
        totals.cost += cost;
        totals.profit += profit;
      }

      return {
        product_id: r.id,
        name: r.name,
        product_code: r.product_code,
        image: r.image,
        deleted: Number(r.status) === 0,
        stock: round3(Number(r.stock)),
        received: round3(Number(r.received)),
        sold_qty: round3(soldQty),
        returned_qty: round3(Number(r.returned_qty)),
        revenue: round2(revenue),
        unit_cost: unitCost == null ? null : round2(unitCost),
        cost: cost == null ? null : round2(cost),
        profit: profit == null ? null : round2(profit),
        profit_percent: profitPercent == null ? null : round2(profitPercent),
      };
    });

    res.json({
      from,
      to,
      totals: {
        stock: round3(totals.stock),
        received: round3(totals.received),
        sold_qty: round3(totals.sold_qty),
        revenue: round2(totals.revenue),
        cost: round2(totals.cost),
        profit: round2(totals.profit),
        profit_percent: totals.cost > 0 ? round2((totals.profit / totals.cost) * 100) : null,
        products_without_cost: totals.products_without_cost,
      },
      items,
    });
  } catch (error) {
    console.error('Get product statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/products/missing
app.get('/api/products/missing', authMiddleware, async (req, res) => {
  try {
    // Optional ?warehouse_id= : compare stock of that warehouse only (default: all warehouses)
    const warehouseId = req.query.warehouse_id ? Number(req.query.warehouse_id) : null;
    if (warehouseId !== null && !Number.isInteger(warehouseId)) {
      return res.status(400).json({ error: 'Invalid warehouse_id' });
    }

    // Get all products with their notification thresholds and total stock (all warehouses or one)
    // Also get the last supplier who delivered this product
    const [rows] = await db.execute(
      `SELECT p.id, p.name, p.manufacturer, p.product_code, p.image, p.notification_threshold, COALESCE(total_stock.total_quantity, 0) as total_stock,
        COALESCE(last_supplier.supplier_id, NULL) as last_supplier_id
       FROM products p
       LEFT JOIN (
         SELECT product_id, SUM(total_pieces) as total_quantity
         FROM warehouse_stock
         ${warehouseId !== null ? 'WHERE warehouse_id = ?' : ''}
         GROUP BY product_id
       ) total_stock ON p.id = total_stock.product_id
       LEFT JOIN (
         SELECT sri.product_id, sr.supplier_id,
         ROW_NUMBER() OVER (PARTITION BY sri.product_id ORDER BY sr.created_at DESC) as rn
         FROM stock_receipt_items sri
         JOIN stock_receipts sr ON sri.receipt_id = sr.id
         WHERE sr.supplier_id IS NOT NULL
       ) last_supplier ON p.id = last_supplier.product_id AND last_supplier.rn = 1
       WHERE p.status = 1 AND COALESCE(total_stock.total_quantity, 0) < p.notification_threshold
       ORDER BY p.name`,
      warehouseId !== null ? [warehouseId] : []
    );

    res.json(rows);
  } catch (error) {
    console.error('Get missing products error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/products/forecast?start_month=YYYY-MM&months=1..3&warehouse_id=
// Purchase forecast: what sold in the same months last year (sales minus returns)
// compared with current stock. Returns only products where stock is short.
// include_zero_stock=1 also returns every active product with stock 0 or less (even if not sold).
app.get('/api/products/forecast', authMiddleware, async (req, res) => {
  try {
    const startMonth = String(req.query.start_month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth)) {
      return res.status(400).json({ error: 'start_month must be YYYY-MM' });
    }
    const months = Number(req.query.months || 3);
    if (![1, 2, 3].includes(months)) {
      return res.status(400).json({ error: 'months must be 1, 2 or 3' });
    }
    const warehouseId = req.query.warehouse_id ? Number(req.query.warehouse_id) : null;
    if (warehouseId !== null && !Number.isInteger(warehouseId)) {
      return res.status(400).json({ error: 'Invalid warehouse_id' });
    }

    // Same months, one year earlier: [from, to)
    const [y, m] = startMonth.split('-').map(Number);
    const fmt = (yy, mm) => `${yy}-${String(mm).padStart(2, '0')}-01`;
    const toIdx = (y - 1) * 12 + (m - 1) + months;
    const from = fmt(y - 1, m);
    const to = fmt(Math.floor(toIdx / 12), (toIdx % 12) + 1);

    const includeZero = req.query.include_zero_stock === '1';

    const whSale = warehouseId !== null ? 'AND s.warehouse_id = ?' : '';
    const whRet = warehouseId !== null ? 'AND r.warehouse_id = ?' : '';
    const whStock = warehouseId !== null ? 'WHERE warehouse_id = ?' : '';
    const wp = warehouseId !== null ? [warehouseId] : [];

    const [rows] = await db.query(
      `SELECT p.id, p.name, p.manufacturer, p.product_code, p.image,
         COALESCE(sl.sold_qty, 0) - COALESCE(rt.returned_qty, 0) AS sold_last_year,
         COALESCE(st.stock, 0) AS total_stock,
         last_supplier.supplier_id AS last_supplier_id
       FROM products p
       ${includeZero ? 'LEFT JOIN' : 'JOIN'} (
         SELECT si.product_id, SUM(si.quantity) AS sold_qty
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         WHERE s.created_at >= ? AND s.created_at < ? ${whSale}
         GROUP BY si.product_id
       ) sl ON sl.product_id = p.id
       LEFT JOIN (
         SELECT ri.product_id, SUM(ri.quantity) AS returned_qty
         FROM return_items ri JOIN returns r ON r.id = ri.return_id
         WHERE r.created_at >= ? AND r.created_at < ? ${whRet}
         GROUP BY ri.product_id
       ) rt ON rt.product_id = p.id
       LEFT JOIN (
         SELECT product_id, SUM(total_pieces) AS stock
         FROM warehouse_stock ${whStock}
         GROUP BY product_id
       ) st ON st.product_id = p.id
       LEFT JOIN (
         SELECT sri.product_id, sr.supplier_id,
           ROW_NUMBER() OVER (PARTITION BY sri.product_id ORDER BY sr.created_at DESC) AS rn
         FROM stock_receipt_items sri
         JOIN stock_receipts sr ON sri.receipt_id = sr.id
         WHERE sr.supplier_id IS NOT NULL
       ) last_supplier ON last_supplier.product_id = p.id AND last_supplier.rn = 1
       WHERE p.status = 1
       HAVING (sold_last_year > 0 AND sold_last_year > total_stock)${includeZero ? ' OR total_stock <= 0' : ''}
       ORDER BY sold_last_year DESC, p.name`,
      [from, to, ...wp, from, to, ...wp, ...wp]
    );

    const round3 = (n) => Math.round(n * 1000) / 1000;
    const items = rows.map((r) => {
      const sold = round3(Number(r.sold_last_year));
      const stock = round3(Number(r.total_stock));
      return {
        id: r.id,
        name: r.name,
        manufacturer: r.manufacturer,
        product_code: r.product_code,
        image: r.image,
        sold_last_year: sold,
        total_stock: stock,
        shortage: round3(Math.max(sold - stock, 0)),
        last_supplier_id: r.last_supplier_id,
      };
    });

    // `to` is exclusive; report the inclusive last day for display
    const lastDay = new Date(Date.UTC(Math.floor(toIdx / 12), toIdx % 12, 0)).toISOString().slice(0, 10);
    // Goods we took from resellers (RECEIPT) in the same period last year vs current stock.
    // One row per product + reseller; folded per product below.
    // The operation's warehouse is the warehouse of its store.
    const whReseller = warehouseId !== null ? 'AND st_r.warehouse_id = ?' : '';
    const [resRows] = await db.query(
      `SELECT p.id, p.name, p.manufacturer, p.product_code, p.image,
         r.id AS reseller_id, r.name AS reseller_name,
         SUM(roi.quantity) AS taken_qty,
         COALESCE(st.stock, 0) AS total_stock
       FROM reseller_operation_items roi
       JOIN reseller_operations ro ON ro.id = roi.operation_id
       JOIN resellers r ON r.id = ro.reseller_id
       JOIN products p ON p.id = roi.product_id
       LEFT JOIN stores st_r ON st_r.id = ro.store_id
       LEFT JOIN (
         SELECT product_id, SUM(total_pieces) AS stock
         FROM warehouse_stock ${whStock}
         GROUP BY product_id
       ) st ON st.product_id = p.id
       WHERE ro.type = 'RECEIPT' AND p.status = 1
         AND ro.date >= ? AND ro.date < ? ${whReseller}
       GROUP BY p.id, r.id`,
      [...wp, from, to, ...wp]
    );

    const byProduct = new Map();
    for (const r of resRows) {
      let p = byProduct.get(r.id);
      if (!p) {
        p = {
          id: r.id,
          name: r.name,
          manufacturer: r.manufacturer,
          product_code: r.product_code,
          image: r.image,
          taken_qty: 0,
          total_stock: round3(Number(r.total_stock)),
          resellers: [],
        };
        byProduct.set(r.id, p);
      }
      const qty = Number(r.taken_qty);
      p.taken_qty += qty;
      p.resellers.push({ id: r.reseller_id, name: r.reseller_name, quantity: round3(qty) });
    }
    const fromResellers = [...byProduct.values()]
      .map((p) => ({ ...p, taken_qty: round3(p.taken_qty), shortage: round3(p.taken_qty - p.total_stock) }))
      .filter((p) => p.shortage > 0)
      .sort((a, b) => b.taken_qty - a.taken_qty || a.name.localeCompare(b.name));

    // Earliest reseller receipt: before it there is no data, the page says so
    const [[{ reseller_data_from }]] = await db.query(
      "SELECT MIN(date) AS reseller_data_from FROM reseller_operations WHERE type = 'RECEIPT'"
    );

    res.json({ period: { from, to: lastDay }, items, from_resellers: fromResellers, reseller_data_from });
  } catch (error) {
    console.error('Get purchase forecast error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/warehouses
app.post('/api/warehouses', authMiddleware, async (req, res) => {
  try {
    const { name } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Warehouse name is required' });
    }

    const [result] = await db.execute(
      'INSERT INTO warehouses (name) VALUES (?)',
      [name]
    );

    res.status(201).json({
      id: result.insertId,
      name,
      message: 'Warehouse added successfully'
    });
  } catch (error) {
    console.error('Add warehouse error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouses
app.get('/api/warehouses', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute('SELECT id, name FROM warehouses WHERE is_active = 1 ORDER BY id');
    res.json(rows);
  } catch (error) {
    console.error('Get warehouses error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/warehouses/:id
app.put('/api/warehouses/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, city, is_default, is_main } = req.body;

    // Validate required fields
    if (!name) {
      return res.status(400).json({ error: 'Warehouse name is required' });
    }

    // Check if warehouse exists
    const [existingWarehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [id]);

    if (existingWarehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // If setting as default, unset other defaults
    if (is_default) {
      await db.execute('UPDATE warehouses SET is_default = 0');
    }

    // If setting as main, unset other main flags
    if (is_main) {
      await db.execute('UPDATE warehouses SET is_main = 0');
    }

    // Prepare update parameters
    let updateQuery = 'UPDATE warehouses SET name = ?';
    let queryParams = [name];

    if (city !== undefined) {
      updateQuery += ', city = ?';
      queryParams.push(city || null);
    }

    if (is_default !== undefined) {
      updateQuery += ', is_default = ?';
      queryParams.push(is_default ? 1 : 0);
    }

    if (is_main !== undefined) {
      updateQuery += ', is_main = ?';
      queryParams.push(is_main ? 1 : 0);
    }

    updateQuery += ' WHERE id = ?';
    queryParams.push(id);

    // Update the warehouse
    const [result] = await db.execute(updateQuery, queryParams);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    const [updatedWarehouse] = await db.execute('SELECT id, name, city, is_default, is_main FROM warehouses WHERE id = ?', [id]);

    res.json({
      ...updatedWarehouse[0],
      message: 'Warehouse updated successfully'
    });
  } catch (error) {
    console.error('Update warehouse error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Supplier Management Routes

// POST /api/suppliers
app.post('/api/suppliers', authMiddleware, async (req, res) => {
  try {
    const { name, phone, balance, status, warehouse_id, currency } = req.body;

    // Validate required fields
    if (!name) {
      return res.status(400).json({ error: 'Supplier name is required' });
    }

    if (!warehouse_id) {
      return res.status(400).json({ error: 'Warehouse ID is required' });
    }

    // Validate currency if provided
    if (currency && !['yuan', 'dollar', 'somoni'].includes(currency)) {
      return res.status(400).json({ error: 'Invalid currency. Must be yuan, dollar, or somoni' });
    }

    // Validate that warehouse exists
    const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
    if (warehouse.length === 0) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    const [result] = await db.execute(
      'INSERT INTO suppliers (name, phone, balance, status, warehouse_id, currency) VALUES (?, ?, ?, ?, ?, ?)',
      [name, phone || null, balance || 0, status !== undefined ? status : 1, warehouse_id, currency || 'somoni']
    );

    res.status(201).json({
      id: result.insertId,
      name,
      phone,
      balance: balance || 0,
      status: status !== undefined ? status : 1,
      warehouse_id,
      currency: currency || 'somoni',
      message: 'Supplier created successfully'
    });
  } catch (error) {
    console.error('Add supplier error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/suppliers
app.get('/api/suppliers', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT id, name, phone, balance, status, warehouse_id, currency, created_at, updated_at FROM suppliers WHERE status IN (1) ORDER BY name'
    );
    res.json(rows);
  } catch (error) {
    console.error('Get suppliers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/suppliers/:id
app.get('/api/suppliers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [rows] = await db.execute(
      'SELECT id, name, phone, balance, status, warehouse_id, currency, created_at, updated_at FROM suppliers WHERE id = ?',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get supplier error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/suppliers/:id
app.put('/api/suppliers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, balance, status, warehouse_id, currency } = req.body;

    // Validate required fields
    if (!name) {
      return res.status(400).json({ error: 'Supplier name is required' });
    }

    if (!warehouse_id) {
      return res.status(400).json({ error: 'Warehouse ID is required' });
    }

    // Validate currency if provided
    if (currency && !['yuan', 'dollar', 'somoni'].includes(currency)) {
      return res.status(400).json({ error: 'Invalid currency. Must be yuan, dollar, or somoni' });
    }

    // Validate that warehouse exists
    const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
    if (warehouse.length === 0) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    // Check if supplier exists and get current currency
    const [existingSupplier] = await db.execute('SELECT id, currency FROM suppliers WHERE id = ?', [id]);

    if (existingSupplier.length === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    // Use existing currency if not provided in update
    const finalCurrency = currency !== undefined ? currency : existingSupplier[0].currency;

    const [result] = await db.execute(
      'UPDATE suppliers SET name = ?, phone = ?, balance = ?, status = ?, warehouse_id = ?, currency = ? WHERE id = ?',
      [name, phone || null, balance !== undefined ? balance : 0, status !== undefined ? status : 1, warehouse_id, finalCurrency, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    const [updatedSupplier] = await db.execute(
      'SELECT id, name, phone, balance, status, warehouse_id, currency, created_at, updated_at FROM suppliers WHERE id = ?',
      [id]
    );

    res.json({
      ...updatedSupplier[0],
      message: 'Supplier updated successfully'
    });
  } catch (error) {
    console.error('Update supplier error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/suppliers/:id/payment
app.post('/api/suppliers/:id/payment', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, warehouse_id, note } = req.body;

    // Validate required fields
    if (!amount) {
      return res.status(400).json({ error: 'Amount is required' });
    }

    // Check if supplier exists
    const [existingSupplier] = await db.execute('SELECT id, balance FROM suppliers WHERE id = ? AND status = 1', [id]);

    if (existingSupplier.length === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    // Validate warehouse if provided
    let warehouseId = null;
    if (warehouse_id) {
      const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
      if (warehouse.length === 0) {
        return res.status(400).json({ error: 'Warehouse not found' });
      }
      warehouseId = warehouse_id;
    }

    // Update supplier balance (decrease it since payment reduces debt)
    const newBalance = parseFloat(existingSupplier[0].balance) - parseFloat(amount);
    await db.execute('UPDATE suppliers SET balance = ? WHERE id = ?', [newBalance, id]);

    // Record the payment operation
    const [result] = await db.execute(
      'INSERT INTO supplier_operations (supplier_id, warehouse_id, sum, type) VALUES (?, ?, ?, ?)',
      [id, warehouseId, amount, 'PAYMENT']
    );

    res.json({
      operation_id: result.insertId,
      supplier_id: id,
      amount: amount,
      new_balance: newBalance,
      message: 'Payment recorded successfully'
    });
  } catch (error) {
    console.error('Record supplier payment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/suppliers/:id (soft delete)
app.delete('/api/suppliers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if supplier exists
    const [existingSupplier] = await db.execute('SELECT id FROM suppliers WHERE id = ?', [id]);

    if (existingSupplier.length === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    // Soft delete by setting status to 0
    await db.execute('UPDATE suppliers SET status = 0 WHERE id = ?', [id]);

    res.json({
      message: 'Supplier deleted successfully'
    });
  } catch (error) {
    console.error('Delete supplier error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/warehouses/:id
app.delete('/api/warehouses/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if warehouse exists
    const [existingWarehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [id]);

    if (existingWarehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Check if warehouse has any real stock (rows with zero quantity do not count)
    const [stockCheck] = await db.execute(
      'SELECT COUNT(*) as count FROM warehouse_stock WHERE warehouse_id = ? AND (total_pieces > 0 OR weight_kg > 0 OR volume_cbm > 0)',
      [id]
    );

    if (stockCheck[0].count > 0) {
      return res.status(400).json({
        error: 'Cannot delete warehouse with existing stock. Please transfer or remove all products first.'
      });
    }

    // Active stores sell from this warehouse, so it cannot disappear from under them
    const [storeCheck] = await db.execute('SELECT COUNT(*) as count FROM stores WHERE warehouse_id = ? AND is_active = 1', [id]);

    if (storeCheck[0].count > 0) {
      return res.status(400).json({
        error: 'Cannot delete warehouse that is assigned to an active store. Please reassign or delete the store first.'
      });
    }

    // Soft delete: receipts, stock history, sales and drivers of this warehouse stay intact
    await db.execute('UPDATE warehouses SET is_active = 0, is_default = 0 WHERE id = ?', [id]);

    res.json({
      message: 'Warehouse deleted successfully'
    });
  } catch (error) {
    console.error('Delete warehouse error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Store Management Routes

// POST /api/stores
app.post('/api/stores', authMiddleware, async (req, res) => {
  try {
    const { name, city, warehouse_id } = req.body;

    // Validate required fields
    if (!name || !warehouse_id) {
      return res.status(400).json({ error: 'Store name and warehouse_id are required' });
    }

    // Check if warehouse exists
    const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
    if (warehouse.length === 0) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    const [result] = await db.execute(
      'INSERT INTO stores (name, city, warehouse_id) VALUES (?, ?, ?)',
      [name, city || null, warehouse_id]
    );

    res.status(201).json({
      id: result.insertId,
      name,
      city,
      warehouse_id,
      message: 'Store added successfully'
    });
  } catch (error) {
    console.error('Add store error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stores
app.get('/api/stores', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT s.id, s.name, s.city, s.warehouse_id, w.name AS warehouse_name ' +
      'FROM stores s ' +
      'JOIN warehouses w ON w.id = s.warehouse_id ' +
      'WHERE s.is_active = 1 ' +
      'ORDER BY s.id'
    );
    res.json(rows);
  } catch (error) {
    console.error('Get stores error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/stores/:id
app.put('/api/stores/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, city, warehouse_id } = req.body;

    // Validate required fields
    if (!name || !warehouse_id) {
      return res.status(400).json({ error: 'Store name and warehouse_id are required' });
    }

    // Check if store exists
    const [existingStore] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [id]);
    if (existingStore.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    // Check if warehouse exists
    const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
    if (warehouse.length === 0) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    const [result] = await db.execute(
      'UPDATE stores SET name = ?, city = ?, warehouse_id = ? WHERE id = ?',
      [name, city || null, warehouse_id, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    const [updatedStore] = await db.execute(
      'SELECT s.id, s.name, s.city, s.warehouse_id, w.name AS warehouse_name ' +
      'FROM stores s ' +
      'JOIN warehouses w ON w.id = s.warehouse_id ' +
      'WHERE s.id = ?',
      [id]
    );

    res.json({
      ...updatedStore[0],
      message: 'Store updated successfully'
    });
  } catch (error) {
    console.error('Update store error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/stores/:id
app.delete('/api/stores/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if store exists
    const [existingStore] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [id]);

    if (existingStore.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    // Soft delete by setting is_active to 0
    await db.execute('UPDATE stores SET is_active = 0 WHERE id = ?', [id]);

    res.json({
      message: 'Store deleted successfully'
    });
  } catch (error) {
    console.error('Delete store error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouses/:id/products
app.get('/api/warehouses/:id/products', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Verify warehouse exists
    const [warehouse] = await db.execute('SELECT id, name FROM warehouses WHERE id = ? AND is_active = 1', [id]);
    if (warehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Get products in the specified warehouse with their latest prices
    const [rows] = await db.execute(
      `SELECT ws.id, ws.product_id, p.name as product_name, p.manufacturer, p.image, p.product_code, 
      ws.total_pieces, ws.weight_kg, ws.volume_cbm, ws.updated_at,
      COALESCE(prices.purchase_cost, 0) as purchase_cost,
      COALESCE(prices.selling_price, 0) as selling_price
      FROM warehouse_stock ws
      JOIN products p ON ws.product_id = p.id
      LEFT JOIN (
        SELECT sri.product_id, sri.purchase_cost, sri.selling_price,
        ROW_NUMBER() OVER (PARTITION BY sri.product_id ORDER BY sr.created_at DESC) as rn
        FROM stock_receipt_items sri
        JOIN stock_receipts sr ON sri.receipt_id = sr.id
      ) prices ON ws.product_id = prices.product_id AND prices.rn = 1
      WHERE ws.warehouse_id = ? AND p.status = 1
      ORDER BY p.name`,
      [id]
    );

    res.json({
      warehouse: warehouse[0],
      products: rows
    });
  } catch (error) {
    console.error('Get warehouse products error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouses/:warehouseId/products/:productId
app.get('/api/warehouses/:warehouseId/products/:productId', authMiddleware, async (req, res) => {
  try {
    const { warehouseId, productId } = req.params;

    // Verify warehouse exists
    const [warehouse] = await db.execute('SELECT id, name FROM warehouses WHERE id = ? AND is_active = 1', [warehouseId]);
    if (warehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Verify product exists
    const [product] = await db.execute(
      'SELECT id, name, manufacturer, image, product_code, created_at FROM products WHERE id = ?',
      [productId]
    );
    if (product.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Get product stock in the specified warehouse
    const [stock] = await db.execute(
      'SELECT ws.id, ws.total_pieces, ws.weight_kg, ws.volume_cbm, ws.updated_at '
      + 'FROM warehouse_stock ws '
      + 'WHERE ws.warehouse_id = ? AND ws.product_id = ?',
      [warehouseId, productId]
    );

    if (stock.length === 0) {
      return res.status(404).json({ error: 'Product not found in this warehouse' });
    }

    res.json({
      warehouse: warehouse[0],
      product: product[0],
      stock: stock[0]
    });
  } catch (error) {
    console.error('Get warehouse product detail error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/inventory/receipt
app.post('/api/inventory/receipt', authMiddleware, async (req, res) => {
  try {
    const { warehouse_id, supplier_id, delivery_driver_id, items } = req.body;

    // Optional: delivery cost (рохкиро, USD) and exchange rates — all nullable
    const toPositiveOrNull = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const delivery_cost = toPositiveOrNull(req.body.delivery_cost);
    const rate_to_usd = toPositiveOrNull(req.body.rate_to_usd);
    const usd_to_somoni = toPositiveOrNull(req.body.usd_to_somoni);

    // Validate required fields
    if (!warehouse_id || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Warehouse ID and items array are required' });
    }

    if (delivery_cost && !delivery_driver_id) {
      return res.status(400).json({ error: 'Для стоимости доставки нужно выбрать доставщика' });
    }

    // Validate that supplier exists and is active
    if (!supplier_id) {
      return res.status(400).json({ error: 'Supplier ID is required' });
    }

    const [supplier] = await db.execute('SELECT id FROM suppliers WHERE id = ? AND status = 1', [supplier_id]);
    if (supplier.length === 0) {
      return res.status(400).json({ error: 'Supplier not found or inactive' });
    }

    // Validate delivery_driver_id if provided
    if (delivery_driver_id) {
      const [driver] = await db.execute('SELECT id FROM delivery_drivers WHERE id = ? AND status = 1', [delivery_driver_id]);
      if (driver.length === 0) {
        return res.status(400).json({ error: 'Delivery driver not found or inactive' });
      }
    }

    // Validate each item
    for (const item of items) {
      if (item.product_id == null || item.boxes_qty == null || item.pieces_per_box == null || item.loose_pieces == null || item.amount == null) {
        return res.status(400).json({ error: 'Each item must have product_id, boxes_qty, pieces_per_box, loose_pieces, amount' });
      }
    }

    // Validate that warehouse and all products are active (not soft-deleted)
    const [activeWarehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouse_id]);
    if (activeWarehouse.length === 0) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    const receiptProductIds = [...new Set(items.map((item) => Number(item.product_id)))];
    const [activeProducts] = await db.query('SELECT id FROM products WHERE id IN (?) AND status = 1', [receiptProductIds]);
    if (activeProducts.length !== receiptProductIds.length) {
      return res.status(400).json({ error: 'One or more products not found or deleted' });
    }

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Calculate total amount from item amounts
      const total_amount = items.reduce((sum, item) => sum + parseFloat(item.amount || 0), 0);

      // Create stock receipt (with delivery_driver_id if provided)
      const [receiptResult] = await connection.execute(
        'INSERT INTO stock_receipts (warehouse_id, created_by, total_amount, supplier_id, delivery_driver_id, rate_to_usd, usd_to_somoni) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [warehouse_id, req.user.id, total_amount, supplier_id || null, delivery_driver_id || null, rate_to_usd, usd_to_somoni]
      );
      const receiptId = receiptResult.insertId;

      // Process each item in the receipt
      for (const item of items) {
        // Calculate total pieces
        const total_pieces = (item.boxes_qty * item.pieces_per_box) + item.loose_pieces;

        // Insert receipt item
        await connection.execute(
          'INSERT INTO stock_receipt_items (receipt_id, product_id, boxes_qty, weight_kg, volume_cbm, amount, purchase_cost, landed_cost, selling_price, pieces_per_box, loose_pieces, total_pieces) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            receiptId,
            item.product_id,
            item.boxes_qty,
            item.weight_kg || null,
            item.volume_cbm || null,
            item.amount,
            item.purchase_cost,
            toPositiveOrNull(item.landed_cost),
            item.selling_price || null,
            item.pieces_per_box,
            item.loose_pieces,
            total_pieces
          ]
        );

        // Update warehouse stock
        const [existingStock] = await connection.execute(
          'SELECT id, total_pieces, weight_kg, volume_cbm FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [warehouse_id, item.product_id]
        );

        if (existingStock.length > 0) {
          // Update existing stock
          const oldTotalPieces = existingStock[0].total_pieces;
          const oldWeight = existingStock[0].weight_kg;
          const oldVolume = existingStock[0].volume_cbm;

          const addedTotalPieces = (item.boxes_qty * item.pieces_per_box) + item.loose_pieces;
          const updatedTotalPieces = oldTotalPieces + addedTotalPieces;
          const updatedWeight = oldWeight ? (parseFloat(oldWeight) + parseFloat(item.weight_kg || 0)) : (item.weight_kg || 0);
          const updatedVolume = oldVolume ? (parseFloat(oldVolume) + parseFloat(item.volume_cbm || 0)) : (item.volume_cbm || 0);

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ?, weight_kg = ?, volume_cbm = ?, updated_at = NOW() WHERE id = ?',
            [updatedTotalPieces, updatedWeight, updatedVolume, existingStock[0].id]
          );

          // Record the IN change for stock history
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, ?, ?, ?, ?, ?)`,
            [
              warehouse_id, item.product_id, req.user.id,
              oldTotalPieces, updatedTotalPieces,
              oldWeight, updatedWeight,
              oldVolume, updatedVolume,
              `Receipt #${receiptId}`
            ]
          );
        } else {
          // Insert new stock record
          const totalPieces = (item.boxes_qty * item.pieces_per_box) + item.loose_pieces;
          await connection.execute(
            'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces, weight_kg, volume_cbm) VALUES (?, ?, ?, ?, ?)',
            [warehouse_id, item.product_id, totalPieces, item.weight_kg || 0, item.volume_cbm || 0]
          );

          // Record the IN change for stock history (new item)
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, ?, ?, ?, ?, ?)`,
            [
              warehouse_id, item.product_id, req.user.id,
              0, totalPieces,
              0, item.weight_kg || 0,
              0, item.volume_cbm || 0,
              `Receipt #${receiptId}`
            ]
          );
        }
      }

      // Update supplier balance (increase it since we received goods from supplier)
      const [currentSupplier] = await connection.execute('SELECT balance FROM suppliers WHERE id = ?', [supplier_id]);
      const newBalance = parseFloat(currentSupplier[0].balance) + parseFloat(total_amount);
      await connection.execute('UPDATE suppliers SET balance = ? WHERE id = ?', [newBalance, supplier_id]);

      // Log the supplier operation for this receipt
      await connection.execute(
        'INSERT INTO supplier_operations (supplier_id, warehouse_id, receipt_id, sum, type) VALUES (?, ?, ?, ?, ?)',
        [supplier_id, warehouse_id, receiptId, total_amount, 'RECEIPT']
      );

      // If delivery driver is specified, create the delivery operation for this receipt.
      // Delivery cost and rate entered in the receipt form are filled in right away
      // (they can still be corrected later in the driver's operations modal).
      if (delivery_driver_id) {
        const convertedSum = rate_to_usd ? total_amount / rate_to_usd : null;
        await connection.execute(
          'INSERT INTO delivery_operations (delivery_driver_id, stock_receipt_id, sum, currency, rate, converted_sum, type) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [delivery_driver_id, receiptId, delivery_cost || 0.00, null, rate_to_usd, convertedSum, 'RECEIPT']
        );

        if (delivery_cost) {
          await recalcDeliveryDriverBalance(connection, delivery_driver_id);
        }
      }

      // Commit transaction
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: receiptId,
        message: 'Inventory receipt added successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Inventory receipt error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/inventory/receipts
app.get('/api/inventory/receipts', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT sr.id, sr.warehouse_id, w.name as warehouse_name, sr.supplier_id, s.name as supplier_name, sr.created_by, u.login as created_by_name,
              sr.created_at, sr.total_amount
       FROM stock_receipts sr
       JOIN warehouses w ON sr.warehouse_id = w.id
       LEFT JOIN suppliers s ON sr.supplier_id = s.id
       JOIN users u ON sr.created_by = u.id
       ORDER BY sr.created_at DESC`
    );

    res.json(rows);
  } catch (error) {
    console.error('Get inventory receipts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/suppliers/:supplierId/operations
app.get('/api/suppliers/:supplierId/operations', authMiddleware, async (req, res) => {
  try {
    const { supplierId } = req.params;
    const { warehouseId, type, limit } = req.query;

    // Verify supplier exists
    const [supplier] = await db.execute('SELECT id, name, phone, balance, currency FROM suppliers WHERE id = ? AND status = 1', [supplierId]);
    if (supplier.length === 0) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    // Build query based on filters
    let query = `SELECT so.id, so.supplier_id, s.name as supplier_name, so.warehouse_id, 
                    w.name as warehouse_name, so.receipt_id, so.sum, so.type, so.date
             FROM supplier_operations so
             LEFT JOIN suppliers s ON so.supplier_id = s.id
             LEFT JOIN warehouses w ON so.warehouse_id = w.id
             WHERE so.supplier_id = ?`;

    const queryParams = [supplierId];

    // Add warehouse filter if provided
    if (warehouseId) {
      query += ' AND so.warehouse_id = ?';
      queryParams.push(warehouseId);
    }

    // Add type filter if provided
    if (type) {
      query += ' AND so.type = ?';
      queryParams.push(type);
    }

    query += ' ORDER BY so.date DESC';

    // Add limit if provided
    if (limit) {
      query += ' LIMIT ?';
      queryParams.push(parseInt(limit));
    }

    const [operations] = await db.execute(query, queryParams);

    res.json({
      supplier: supplier[0],
      operations: operations
    });
  } catch (error) {
    console.error('Get supplier operations error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/suppliers/stats/payment-summary - Get supplier payment and receipt statistics
app.get('/api/suppliers/stats/payment-summary', authMiddleware, async (req, res) => {
  try {
    const { warehouse_id, start_date, end_date } = req.query;
    
    // Build query with optional filters
    let whereConditions = ['s.status = 1', "s.name != 'ТестовыйПоставщик'"];
    let params = [];
    
    if (warehouse_id) {
      whereConditions.push('(so.warehouse_id = ? OR (so.warehouse_id IS NULL AND s.warehouse_id = ?))');
      params.push(parseInt(warehouse_id, 10), parseInt(warehouse_id, 10));
    }
    
    if (start_date) {
      whereConditions.push('so.date >= ?');
      params.push(start_date);
    }
    
    if (end_date) {
      whereConditions.push('so.date <= ?');
      params.push(end_date);
    }
    
    const whereClause = whereConditions.join(' AND ');
    
    // Get statistics by supplier
    const query = `
      SELECT 
        s.id as supplier_id,
        s.name as supplier_name,
        s.currency,
        COALESCE(SUM(CASE WHEN so.type = 'RECEIPT' THEN so.sum ELSE 0 END), 0) as total_receipts,
        COALESCE(SUM(CASE WHEN so.type = 'PAYMENT' THEN so.sum ELSE 0 END), 0) as total_payments,
        (COALESCE(SUM(CASE WHEN so.type = 'RECEIPT' THEN so.sum ELSE 0 END), 0) - 
         COALESCE(SUM(CASE WHEN so.type = 'PAYMENT' THEN so.sum ELSE 0 END), 0)) as remaining_balance,
        COUNT(CASE WHEN so.type = 'RECEIPT' THEN 1 END) as receipt_count,
        COUNT(CASE WHEN so.type = 'PAYMENT' THEN 1 END) as payment_count
      FROM suppliers s
      LEFT JOIN supplier_operations so ON s.id = so.supplier_id
      WHERE ${whereClause}
      GROUP BY s.id, s.name, s.currency
      ORDER BY remaining_balance DESC
    `;
    
    const [results] = await db.execute(query, params);
    
    // Calculate grand totals
    const grandTotals = results.reduce((acc, row) => ({
      total_receipts: acc.total_receipts + parseFloat(row.total_receipts),
      total_payments: acc.total_payments + parseFloat(row.total_payments),
      remaining_balance: acc.remaining_balance + parseFloat(row.remaining_balance)
    }), { total_receipts: 0, total_payments: 0, remaining_balance: 0 });
    
    res.json({
      summary: {
        total_receipts: grandTotals.total_receipts,
        total_payments: grandTotals.total_payments,
        remaining_balance: grandTotals.remaining_balance,
        active_suppliers: results.length
      },
      suppliers: results
    });
    
  } catch (error) {
    console.error('Get supplier payment stats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouses/:warehouseId/suppliers
app.get('/api/warehouses/:warehouseId/suppliers', authMiddleware, async (req, res) => {
  try {
    const { warehouseId } = req.params;

    // Verify warehouse exists
    const [warehouse] = await db.execute('SELECT id, name FROM warehouses WHERE id = ? AND is_active = 1', [warehouseId]);
    if (warehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Get suppliers that are directly assigned to this warehouse
    const [suppliers] = await db.execute(
      `SELECT id, name, phone, balance, status, warehouse_id, currency, created_at, updated_at
       FROM suppliers 
       WHERE warehouse_id = ? AND status = 1
       ORDER BY name`,
      [warehouseId]
    );

    res.json({
      warehouse: warehouse[0],
      suppliers: suppliers
    });
  } catch (error) {
    console.error('Get warehouse suppliers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});



// GET /api/inventory/receipt/:id
app.get('/api/inventory/receipt/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Get receipt header
    const [receiptRows] = await db.execute(
      `SELECT sr.id, sr.warehouse_id, w.name as warehouse_name, sr.supplier_id, s.name as supplier_name, sr.created_by, u.login as created_by_name,
              sr.created_at, sr.total_amount, sr.rate_to_usd, sr.usd_to_somoni, s.currency as supplier_currency,
              (SELECT dop.sum FROM delivery_operations dop WHERE dop.stock_receipt_id = sr.id AND dop.type = 'RECEIPT' LIMIT 1) as delivery_cost
       FROM stock_receipts sr
       JOIN warehouses w ON sr.warehouse_id = w.id
       LEFT JOIN suppliers s ON sr.supplier_id = s.id
       JOIN users u ON sr.created_by = u.id
       WHERE sr.id = ?`,
      [id]
    );

    if (receiptRows.length === 0) {
      return res.status(404).json({ error: 'Inventory receipt not found' });
    }

    // Get receipt items
    const [itemRows] = await db.execute(
      'SELECT sri.id, sri.product_id, p.name as product_name, p.manufacturer, p.image, p.product_code, sri.boxes_qty, sri.pieces_per_box, sri.loose_pieces, sri.total_pieces, '
      + 'sri.weight_kg, sri.volume_cbm, sri.amount, sri.purchase_cost, sri.landed_cost, sri.selling_price '
      + 'FROM stock_receipt_items sri '
      + 'JOIN products p ON sri.product_id = p.id '
      + 'WHERE sri.receipt_id = ?',
      [id]
    );

    res.json({
      ...receiptRows[0],
      items: itemRows
    });
  } catch (error) {
    console.error('Get inventory receipt error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stock-receipt-items
app.get('/api/stock-receipt-items', authMiddleware, async (req, res) => {
  try {
    const { receipt_id, supplier_id, warehouse_id } = req.query;

    // Build query based on provided filters
    let query = 'SELECT sri.*, p.name as product_name, p.manufacturer, p.image, p.product_code ';
    query += 'FROM stock_receipt_items sri ';
    query += 'JOIN stock_receipts sr ON sri.receipt_id = sr.id ';
    query += 'JOIN products p ON sri.product_id = p.id ';

    const queryParams = [];
    let whereConditions = [];

    if (receipt_id) {
      whereConditions.push('sri.receipt_id = ?');
      queryParams.push(receipt_id);
    }

    if (supplier_id) {
      whereConditions.push('sr.supplier_id = ?');
      queryParams.push(supplier_id);
    }

    if (warehouse_id) {
      whereConditions.push('sr.warehouse_id = ?');
      queryParams.push(warehouse_id);
    }

    if (whereConditions.length > 0) {
      query += 'WHERE ' + whereConditions.join(' AND ');
    }

    query += ' ORDER BY sri.id DESC';

    const [rows] = await db.execute(query, queryParams);

    res.json(rows);
  } catch (error) {
    console.error('Get stock receipt items error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouse/stock
app.get('/api/warehouse/stock', authMiddleware, async (req, res) => {
  try {
    // Get warehouse stock with purchase and selling prices
    const [rows] = await db.execute(
      `SELECT ws.id, ws.warehouse_id, w.name as warehouse_name, ws.product_id, p.name as product_name, p.product_code,
              ws.total_pieces, ws.weight_kg, ws.volume_cbm, ws.updated_at
       FROM warehouse_stock ws
       JOIN warehouses w ON ws.warehouse_id = w.id
       JOIN products p ON ws.product_id = p.id
       WHERE p.status = 1 AND w.is_active = 1
       ORDER BY w.name, p.name`
    );

    // Add purchase and selling prices for each item
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      // Get the most recent purchase and selling prices for this product from stock receipts
      const [priceRows] = await db.execute(
        `SELECT sri.purchase_cost, sri.selling_price 
        FROM stock_receipt_items sri 
        JOIN stock_receipts sr ON sri.receipt_id = sr.id 
        WHERE sri.product_id = ? 
        ORDER BY sr.created_at DESC 
        LIMIT 1`,
        [row.product_id]
      );

      row.purchase_cost = priceRows.length > 0 ? priceRows[0].purchase_cost : 0;
      row.selling_price = priceRows.length > 0 ? priceRows[0].selling_price : 0;
    }

    res.json(rows);
  } catch (error) {
    console.error('Get warehouse stock error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/warehouse/stock/:id
app.put('/api/warehouse/stock/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { total_pieces, weight_kg, volume_cbm, reason } = req.body;

    // Get current stock
    const [currentStock] = await db.execute(
      'SELECT warehouse_id, product_id, total_pieces as current_total_pieces, weight_kg as current_weight, volume_cbm as current_volume FROM warehouse_stock WHERE id = ?',
      [id]
    );

    if (currentStock.length === 0) {
      return res.status(404).json({ error: 'Stock record not found' });
    }

    const stock = currentStock[0];

    // Update stock
    const [result] = await db.execute(
      'UPDATE warehouse_stock SET total_pieces = ?, weight_kg = ?, volume_cbm = ?, updated_at = NOW() WHERE id = ?',
      [total_pieces, weight_kg, volume_cbm, id]
    );

    // Record the change in history
    await db.execute(
      `INSERT INTO stock_changes 
       (warehouse_id, product_id, user_id, change_type, old_total_pieces, new_total_pieces,
        old_weight_kg, new_weight_kg, old_volume_cbm, new_volume_cbm, reason)
       VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, ?)`,
      [
        stock.warehouse_id, stock.product_id, req.user.id,
        stock.current_total_pieces, total_pieces,
        stock.current_weight, weight_kg,
        stock.current_volume, volume_cbm,
        reason || null
      ]
    );

    res.json({
      id,
      message: 'Stock updated successfully'
    });
  } catch (error) {
    console.error('Update warehouse stock error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/warehouse/stock/move
app.post('/api/warehouse/stock/move', authMiddleware, async (req, res) => {
  try {
    const { from_warehouse_id, to_warehouse_id, product_id, total_pieces, weight_kg, volume_cbm, reason } = req.body;
    const items = Array.isArray(req.body.items)
      ? req.body.items
      : [{ product_id, total_pieces, weight_kg, volume_cbm }];

    if (!from_warehouse_id || !to_warehouse_id || items.length === 0) {
      return res.status(400).json({ error: 'Required fields are missing or invalid' });
    }

    const normalizedItems = items.map((item) => ({
      product_id: item.product_id,
      total_pieces: toQty(item.total_pieces),
      weight_kg: parseFloat(item.weight_kg || 0),
      volume_cbm: parseFloat(item.volume_cbm || 0)
    }));

    const invalidItem = normalizedItems.find((item) => (
      !item.product_id
      || !Number.isFinite(item.total_pieces)
      || item.total_pieces <= 0
      || !Number.isFinite(item.weight_kg)
      || item.weight_kg < 0
      || !Number.isFinite(item.volume_cbm)
      || item.volume_cbm < 0
    ));

    if (invalidItem) {
      return res.status(400).json({ error: 'Each item must have valid product_id and positive total_pieces' });
    }

    // Both warehouses must be active (not soft-deleted)
    const moveWarehouseIds = [...new Set([Number(from_warehouse_id), Number(to_warehouse_id)])];
    const [activeMoveWarehouses] = await db.query('SELECT id FROM warehouses WHERE id IN (?) AND is_active = 1', [moveWarehouseIds]);
    if (activeMoveWarehouses.length !== moveWarehouseIds.length) {
      return res.status(400).json({ error: 'Warehouse not found' });
    }

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      for (const item of normalizedItems) {
        const { product_id: itemProductId, total_pieces: qty, weight_kg: itemWeight, volume_cbm: itemVolume } = item;

        // Get current stock in source warehouse
        const [fromStock] = await connection.execute(
          'SELECT id, total_pieces as current_total_pieces, weight_kg as current_weight, volume_cbm as current_volume FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [from_warehouse_id, itemProductId]
        );

        if (fromStock.length === 0) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: `Not enough stock in source warehouse for product ID: ${itemProductId}` });
        }

        const stock = fromStock[0];

        // Check if we have enough stock
        if (stock.current_total_pieces < qty) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: `Not enough stock in source warehouse for product ID: ${itemProductId}` });
        }

        // Check if we have enough weight and volume to subtract
        if (stock.current_weight != null && itemWeight > parseFloat(stock.current_weight || 0)) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: `Not enough weight in source warehouse for product ID: ${itemProductId}` });
        }

        if (stock.current_volume != null && itemVolume > parseFloat(stock.current_volume || 0)) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: `Not enough volume in source warehouse for product ID: ${itemProductId}` });
        }

        // Update source warehouse (subtract stock)
        const newFromTotalPieces = roundQty(stock.current_total_pieces - qty);
        const newFromWeight = Math.max(0, parseFloat(stock.current_weight || 0) - itemWeight);
        const newFromVolume = Math.max(0, parseFloat(stock.current_volume || 0) - itemVolume);

        await connection.execute(
          'UPDATE warehouse_stock SET total_pieces = ?, weight_kg = ?, volume_cbm = ?, updated_at = NOW() WHERE id = ?',
          [newFromTotalPieces, newFromWeight, newFromVolume, stock.id]
        );

        // Record the OUT change
        await connection.execute(
          `INSERT INTO stock_changes 
           (warehouse_id, product_id, user_id, change_type, old_total_pieces, new_total_pieces,
            old_weight_kg, new_weight_kg, old_volume_cbm, new_volume_cbm, reason)
           VALUES (?, ?, ?, 'OUT', ?, ?, ?, ?, ?, ?, ?)`,
          [
            from_warehouse_id, itemProductId, req.user.id,
            stock.current_total_pieces, newFromTotalPieces,
            stock.current_weight, newFromWeight,
            stock.current_volume, newFromVolume,
            reason || `Transfer to warehouse ${to_warehouse_id}`
          ]
        );

        // Update destination warehouse (add stock)
        const [toStock] = await connection.execute(
          'SELECT id, total_pieces as current_total_pieces, weight_kg as current_weight, volume_cbm as current_volume FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [to_warehouse_id, itemProductId]
        );

        if (toStock.length > 0) {
          // Update existing stock in destination
          const newToTotalPieces = roundQty(toStock[0].current_total_pieces + qty);
          const newToWeight = parseFloat(toStock[0].current_weight || 0) + itemWeight;
          const newToVolume = parseFloat(toStock[0].current_volume || 0) + itemVolume;

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ?, weight_kg = ?, volume_cbm = ?, updated_at = NOW() WHERE id = ?',
            [newToTotalPieces, newToWeight, newToVolume, toStock[0].id]
          );
        } else {
          // Create new stock record in destination
          await connection.execute(
            'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces, weight_kg, volume_cbm) VALUES (?, ?, ?, ?, ?)',
            [to_warehouse_id, itemProductId, qty, itemWeight, itemVolume]
          );
        }

        // Record the IN change (correct old/new values)
        const toOldPieces = toStock.length > 0 ? toStock[0].current_total_pieces : 0;
        const toOldWeight = toStock.length > 0 ? (parseFloat(toStock[0].current_weight) || 0) : 0;
        const toOldVolume = toStock.length > 0 ? (parseFloat(toStock[0].current_volume) || 0) : 0;

        const toNewPieces = toOldPieces + qty;
        const toNewWeight = toOldWeight + itemWeight;
        const toNewVolume = toOldVolume + itemVolume;

        await connection.execute(
          `INSERT INTO stock_changes 
           (warehouse_id, product_id, user_id, change_type,
            old_total_pieces, new_total_pieces,
            old_weight_kg, new_weight_kg,
            old_volume_cbm, new_volume_cbm, reason)
           VALUES (?, ?, ?, 'IN', ?, ?, ?, ?, ?, ?, ?)`,
          [
            to_warehouse_id, itemProductId, req.user.id,
            toOldPieces, toNewPieces,
            toOldWeight, toNewWeight,
            toOldVolume, toNewVolume,
            reason || `Transfer from warehouse ${from_warehouse_id}`
          ]
        );
      }

      // Commit transaction
      await connection.commit();
      connection.release();

      res.json({
        message: 'Stock moved successfully',
        moved_items: normalizedItems.length
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Move warehouse stock error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stock/history
app.get('/api/stock/history', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT sc.id, sc.warehouse_id, w.name as warehouse_name, sc.product_id, p.name as product_name, p.product_code, '
      + 'p.manufacturer, p.image, sc.user_id, u.login as user_name, sc.change_type, '
      + 'sc.old_total_pieces, sc.new_total_pieces, '
      + 'sc.old_weight_kg, sc.new_weight_kg, sc.old_volume_cbm, sc.new_volume_cbm, '
      + 'sc.reason, sc.created_at '
      + 'FROM stock_changes sc '
      + 'JOIN warehouses w ON sc.warehouse_id = w.id '
      + 'JOIN products p ON sc.product_id = p.id '
      + 'JOIN users u ON sc.user_id = u.id '
      + 'ORDER BY sc.created_at DESC'
    );

    res.json(rows);
  } catch (error) {
    console.error('Get stock history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stock/history/:id
app.get('/api/stock/history/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [rows] = await db.execute(
      'SELECT sc.id, sc.warehouse_id, w.name as warehouse_name, sc.product_id, p.name as product_name, p.product_code, '
      + 'p.manufacturer, p.image, sc.user_id, u.login as user_name, sc.change_type, '
      + 'sc.old_total_pieces, sc.new_total_pieces, '
      + 'sc.old_weight_kg, sc.new_weight_kg, sc.old_volume_cbm, sc.new_volume_cbm, '
      + 'sc.reason, sc.created_at '
      + 'FROM stock_changes sc '
      + 'JOIN warehouses w ON sc.warehouse_id = w.id '
      + 'JOIN products p ON sc.product_id = p.id '
      + 'JOIN users u ON sc.user_id = u.id '
      + 'WHERE sc.id = ?',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Stock change record not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get stock history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Customer Management Routes

// POST /api/customers
app.post('/api/customers', authMiddleware, authorizeStoreAccess(false), async (req, res) => {
  try {
    const { full_name, phone, city, store_id } = req.body;

    if (!full_name) {
      return res.status(400).json({ error: 'Full name is required' });
    }

    let actualStoreId = store_id;

    // For regular users, override store_id to their assigned store
    if (req.user.role !== 'ADMIN') {
      actualStoreId = req.userStoreId;
    } else {
      // For admins, store_id is required in request
      if (!store_id) {
        return res.status(400).json({ error: 'Store ID is required' });
      }
    }

    // Validate that store exists
    const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [actualStoreId]);
    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found' });
    }

    const [result] = await db.execute(
      'INSERT INTO customers (full_name, phone, city, store_id) VALUES (?, ?, ?, ?)',
      [full_name, phone || null, city || null, actualStoreId]
    );

    res.status(201).json({
      id: result.insertId,
      full_name,
      phone,
      city,
      store_id: actualStoreId,
      balance: 0,
      message: 'Customer created successfully'
    });
  } catch (error) {
    console.error('Add customer error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/customers
app.get('/api/customers', authMiddleware, authorizeStoreAccess(true), async (req, res) => {
  try {
    let query;
    let params = [];

    if (req.user.role === 'ADMIN') {
      // Admins see all customers
      query = 'SELECT id, full_name, phone, city, store_id, balance, created_at, updated_at FROM customers WHERE status = 1 ORDER BY created_at DESC';
    } else {
      // Regular users see only customers from their store
      query = 'SELECT id, full_name, phone, city, store_id, balance, created_at, updated_at FROM customers WHERE store_id = ? AND status = 1 ORDER BY created_at DESC';
      params = [req.userStoreId];
    }

    const [rows] = await db.execute(query, params);
    res.json(rows);
  } catch (error) {
    console.error('Get customers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/customers/:id
app.get('/api/customers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [rows] = await db.execute('SELECT id, full_name, phone, city, store_id, balance, created_at, updated_at FROM customers WHERE id = ? AND status = 1', [id]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get customer error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/customers/:id
app.put('/api/customers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { full_name, phone, city, store_id } = req.body;

    if (!full_name) {
      return res.status(400).json({ error: 'Full name is required' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'Store ID is required' });
    }

    // Validate that store exists
    const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found' });
    }

    const [result] = await db.execute(
      'UPDATE customers SET full_name = ?, phone = ?, city = ?, store_id = ? WHERE id = ? AND status = 1',
      [full_name, phone || null, city || null, store_id || null, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const [updatedCustomer] = await db.execute('SELECT id, full_name, phone, city, store_id, balance, created_at, updated_at FROM customers WHERE id = ?', [id]);

    res.json({
      ...updatedCustomer[0],
      message: 'Customer updated successfully'
    });
  } catch (error) {
    console.error('Update customer error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stores/:storeId/customers
app.get('/api/stores/:storeId/customers', authMiddleware, async (req, res) => {
  try {
    const { storeId } = req.params;

    // Verify store exists
    const [store] = await db.execute('SELECT id, name, warehouse_id FROM stores WHERE id = ?', [storeId]);
    if (store.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    // Get all customers with this store_id
    const [customers] = await db.execute(
      `SELECT c.id, c.full_name, c.phone, c.city, c.store_id, c.balance, c.created_at, c.updated_at
       FROM customers c
       WHERE c.store_id = ? AND c.status = 1
       ORDER BY c.full_name`,
      [storeId]
    );

    res.json({
      store: store[0],
      customers: customers
    });
  } catch (error) {
    console.error('Get store customers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/customers/:customerId/sales/:storeId
app.get('/api/customers/:customerId/sales/:storeId', authMiddleware, async (req, res) => {
  try {
    const { customerId, storeId } = req.params;

    // Verify customer exists
    const [customer] = await db.execute('SELECT id, full_name, phone, city, balance FROM customers WHERE id = ?', [customerId]);
    if (customer.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    // Verify store exists
    const [store] = await db.execute('SELECT id, name, warehouse_id FROM stores WHERE id = ?', [storeId]);
    if (store.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    // Get sales records for this customer at this store
    const [sales] = await db.execute(
      `SELECT s.id, s.customer_id, c.full_name as customer_name, s.total_amount, s.payment_status, s.created_by,
              u.login as created_by_name, s.created_at, s.store_id, s.warehouse_id,
              st.name as store_name, w.name as warehouse_name
       FROM sales s
       LEFT JOIN customers c ON s.customer_id = c.id
       LEFT JOIN stores st ON s.store_id = st.id
       LEFT JOIN warehouses w ON s.warehouse_id = w.id
       JOIN users u ON s.created_by = u.id
       WHERE s.customer_id = ? AND s.store_id = ?
       ORDER BY s.created_at DESC`,
      [customerId, storeId]
    );

    res.json({
      customer: customer[0],
      store: store[0],
      sales: sales
    });
  } catch (error) {
    console.error('Get customer store sales error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/customers/:id
app.delete('/api/customers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [existingCustomer] = await db.execute('SELECT id, balance FROM customers WHERE id = ? AND status = 1', [id]);

    if (existingCustomer.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    // A customer with an outstanding balance (debt or prepayment) cannot be deleted
    if (parseFloat(existingCustomer[0].balance) !== 0) {
      return res.status(400).json({
        error: 'Cannot delete customer with a non-zero balance. Settle the balance first.'
      });
    }

    // Soft delete: sales, returns and balance history of this customer stay intact
    await db.execute('UPDATE customers SET status = 0 WHERE id = ?', [id]);

    res.json({ message: 'Customer deleted successfully' });
  } catch (error) {
    console.error('Delete customer error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/customers/:id/details
app.get('/api/customers/:id/details', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { month, year } = req.query;

    // Get customer info
    const [customerRows] = await db.execute(
      'SELECT id, full_name, phone, city, balance, created_at, updated_at FROM customers WHERE id = ? AND status = 1',
      [id]
    );

    if (customerRows.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const customer = customerRows[0];

    // Build date condition for filtering
    let dateCondition = '';
    const dateParams = [];
    if (month && year) {
      dateCondition = ' AND MONTH(s.created_at) = ? AND YEAR(s.created_at) = ?';
      dateParams.push(parseInt(month), parseInt(year));
    } else if (month) {
      dateCondition = ' AND MONTH(s.created_at) = ?';
      dateParams.push(parseInt(month));
    } else if (year) {
      dateCondition = ' AND YEAR(s.created_at) = ?';
      dateParams.push(parseInt(year));
    }

    // Get customer's sales
    const [sales] = await db.execute(
      `SELECT s.id, s.total_amount, s.created_at as transaction_date, 'sale' as transaction_type
       FROM sales s
       WHERE s.customer_id = ?` + dateCondition + `
       ORDER BY s.created_at DESC`,
      [id, ...dateParams]
    );

    // Get customer's returns
    const [returns] = await db.execute(
      `SELECT r.id, r.total_amount, r.created_at as transaction_date, 'return' as transaction_type
       FROM returns r
       WHERE r.customer_id = ?` + dateCondition + `
       ORDER BY r.created_at DESC`,
      [id, ...dateParams]
    );

    // Get customer's payment operations
    let paymentDateCondition = '';
    const paymentDateParams = [];
    if (month && year) {
      paymentDateCondition = ' AND MONTH(co.date) = ? AND YEAR(co.date) = ?';
      paymentDateParams.push(parseInt(month), parseInt(year));
    } else if (month) {
      paymentDateCondition = ' AND MONTH(co.date) = ?';
      paymentDateParams.push(parseInt(month));
    } else if (year) {
      paymentDateCondition = ' AND YEAR(co.date) = ?';
      paymentDateParams.push(parseInt(year));
    }

    const [payments] = await db.execute(
      `SELECT co.id, co.sum as total_amount, co.date as transaction_date, 'payment' as transaction_type
       FROM customer_operations co
       WHERE co.customer_id = ? AND co.type = 'PAYMENT'` + paymentDateCondition + `
       ORDER BY co.date DESC`,
      [id, ...paymentDateParams]
    );

    // Combine and sort all transactions
    const allTransactions = [
      ...sales.map(s => ({
        id: s.id,
        amount: s.total_amount,
        date: s.transaction_date,
        type: s.transaction_type
      })),
      ...returns.map(r => ({
        id: r.id,
        amount: r.total_amount,
        date: r.transaction_date,
        type: r.transaction_type
      })),
      ...payments.map(p => ({
        id: p.id,
        amount: p.total_amount,
        date: p.transaction_date,
        type: p.transaction_type
      }))
    ];

    // Sort by date (newest first)
    allTransactions.sort((a, b) => new Date(b.date) - new Date(a.date));

    res.json({
      ...customer,
      transactions: allTransactions
    });
  } catch (error) {
    console.error('Get customer details error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/customers/:id/payment
app.post('/api/customers/:id/payment', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, payment_method, note, store_id } = req.body;

    // Validate required fields
    if (!amount) {
      return res.status(400).json({ error: 'Amount is required' });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }

    // Validate customer exists
    const [customer] = await db.execute('SELECT id, balance, full_name FROM customers WHERE id = ? AND status = 1', [id]);
    if (customer.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    // Validate store if provided
    if (store_id) {
      const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
      if (store.length === 0) {
        return res.status(400).json({ error: 'Store not found' });
      }
    }

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Record the payment in customer_operations table
      const [result] = await connection.execute(
        'INSERT INTO customer_operations (customer_id, store_id, sale_id, sum, type, date) VALUES (?, ?, ?, ?, ?, CURDATE())',
        [id, store_id || null, null, parsedAmount, 'PAYMENT']
      );

      // Update customer balance (reduce debt/negative balance)
      const newBalance = parseFloat(customer[0].balance) + parsedAmount;
      await connection.execute('UPDATE customers SET balance = ? WHERE id = ?', [newBalance, id]);

      // Commit transaction
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: result.insertId,
        customer_id: id,
        customer_name: customer[0].full_name,
        amount: parsedAmount,
        payment_method: payment_method || 'CASH',
        note: note || null,
        store_id: store_id || null,
        new_balance: newBalance,
        message: 'Customer payment recorded successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Record customer payment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/retail-debtors
app.get('/api/retail-debtors', authMiddleware, async (req, res) => {
  try {
    const { store_id } = req.query;

    // For non-admin users, restrict to their store
    let storeFilter = '';
    const params = [];
    if (req.user.role !== 'ADMIN') {
      storeFilter = 'WHERE rd.store_id = ?';
      params.push(req.userStoreId);
    } else if (store_id) {
      storeFilter = 'WHERE rd.store_id = ?';
      params.push(store_id);
    }

    const [debtors] = await db.execute(`
      SELECT
        MIN(rd.id) as id,
        rd.customer_name,
        rd.phone,
        rd.store_id,
        MIN(rd.created_at) as created_at,
        MAX(rd.debt_deadline) as debt_deadline,
        MAX(rd.is_blacklisted) as is_blacklisted,
        MAX(rd.blacklist_reason) as blacklist_reason,
        SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) as total_debt,
        SUM(CASE WHEN ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END) as total_paid,
        (SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) -
         SUM(CASE WHEN ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END)) as remaining_balance,
        CASE WHEN MAX(rd.debt_deadline) IS NOT NULL AND MAX(rd.debt_deadline) < CURDATE() THEN 1 ELSE 0 END as is_overdue
      FROM retail_debtors rd
      LEFT JOIN retail_operations ro ON rd.id = ro.retail_debtor_id
      ${storeFilter}
      GROUP BY rd.customer_name, rd.phone, rd.store_id
      HAVING remaining_balance > 0 OR MAX(rd.is_blacklisted) = 1
      ORDER BY MAX(rd.is_blacklisted) DESC, is_overdue DESC, remaining_balance DESC
    `, params);

    res.json(debtors);
  } catch (error) {
    console.error('Get retail debtors error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/retail-debtors
app.post('/api/retail-debtors', authMiddleware, async (req, res) => {
  try {
    const { customer_name, phone, sale_id, amount, store_id } = req.body;

    // Валидация
    if (!customer_name || !sale_id || !amount) {
      return res.status(400).json({ error: 'Customer name, sale_id and amount are required' });
    }

    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Determine store for debtor (admins can pass store_id, users are limited to their store)
      let actualStoreId = store_id;
      if (req.user.role !== 'ADMIN') {
        actualStoreId = req.userStoreId;
      } else {
        if (!actualStoreId) {
          return res.status(400).json({ error: 'Store ID is required for admin when creating retail debtor' });
        }
      }

      // Validate that store exists (if provided)
      if (actualStoreId) {
        const [storeCheck] = await connection.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [actualStoreId]);
        if (storeCheck.length === 0) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: 'Store not found' });
        }
      }

      // Создаем должника
      const [debtorResult] = await connection.execute(
        'INSERT INTO retail_debtors (customer_name, phone, store_id) VALUES (?, ?, ?)',
        [customer_name, phone || null, actualStoreId || null]
      );

      const debtorId = debtorResult.insertId;

      // Создаем операцию долга
      await connection.execute(
        'INSERT INTO retail_operations (retail_debtor_id, sale_id, amount, type) VALUES (?, ?, ?, ?)',
        [debtorId, sale_id, amount, 'DEBT']
      );

      await connection.commit();
      connection.release();

      res.status(201).json({
        id: debtorId,
        customer_name,
        phone,
        message: 'Retail debtor created successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Create retail debtor error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/retail-debtors/history?store_id=&from=YYYY-MM-DD&to=YYYY-MM-DD
// History of retail debts, including clients who already paid everything off.
// clients: everyone with an operation in the period (period totals + current overall balance)
// operations: every debt / payment / return in the period, newest first
// Must stay above /api/retail-debtors/:id so "history" is not taken as an id.
app.get('/api/retail-debtors/history', authMiddleware, async (req, res) => {
  try {
    const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const from = isDate(req.query.from) ? req.query.from : null;
    const to = isDate(req.query.to) ? req.query.to : null;

    let storeId = null;
    if (req.user.role !== 'ADMIN') {
      storeId = req.userStoreId;
    } else if (req.query.store_id) {
      storeId = Number(req.query.store_id);
      if (!Number.isInteger(storeId)) {
        return res.status(400).json({ error: 'Invalid store_id' });
      }
    }

    // Period condition on retail_operations.created_at (`to` is inclusive)
    const periodParts = [];
    const periodParams = [];
    if (from) { periodParts.push('ro.created_at >= ?'); periodParams.push(from); }
    if (to) { periodParts.push('ro.created_at < DATE_ADD(?, INTERVAL 1 DAY)'); periodParams.push(to); }
    const inPeriod = periodParts.length ? `(${periodParts.join(' AND ')})` : '1';

    const storeWhere = storeId !== null ? 'WHERE rd.store_id = ?' : '';
    const storeParams = storeId !== null ? [storeId] : [];

    const [clients] = await db.query(`
      SELECT
        MIN(rd.id) AS id,
        rd.customer_name,
        rd.phone,
        rd.store_id,
        MAX(rd.is_blacklisted) AS is_blacklisted,
        SUM(CASE WHEN ro.in_period = 1 AND ro.type = 'DEBT' THEN ro.amount ELSE 0 END) AS period_debt,
        SUM(CASE WHEN ro.in_period = 1 AND ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END) AS period_paid,
        SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) AS total_debt,
        SUM(CASE WHEN ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END) AS total_paid,
        MAX(CASE WHEN ro.in_period = 1 THEN ro.created_at END) AS last_operation_at
      FROM retail_debtors rd
      JOIN (
        SELECT ro.*, CASE WHEN ${inPeriod} THEN 1 ELSE 0 END AS in_period
        FROM retail_operations ro
      ) ro ON ro.retail_debtor_id = rd.id
      ${storeWhere}
      GROUP BY rd.customer_name, rd.phone, rd.store_id
      HAVING last_operation_at IS NOT NULL
      ORDER BY last_operation_at DESC
    `, [...periodParams, ...storeParams]);

    const opsWhere = [inPeriod];
    if (storeId !== null) opsWhere.push('rd.store_id = ?');
    const [operations] = await db.query(`
      SELECT
        ro.id,
        ro.retail_debtor_id,
        rd.customer_name,
        rd.phone,
        ro.type,
        ro.amount,
        ro.description,
        ro.created_at,
        ro.sale_id
      FROM retail_operations ro
      JOIN retail_debtors rd ON rd.id = ro.retail_debtor_id
      WHERE ${opsWhere.join(' AND ')}
      ORDER BY ro.created_at DESC, ro.id DESC
    `, [...periodParams, ...storeParams]);

    const round2 = (n) => Math.round(Number(n) * 100) / 100;
    res.json({
      clients: clients.map((c) => {
        const balance = round2(Number(c.total_debt) - Number(c.total_paid));
        return {
          id: c.id,
          customer_name: c.customer_name,
          phone: c.phone,
          is_blacklisted: c.is_blacklisted ? 1 : 0,
          period_debt: round2(c.period_debt),
          period_paid: round2(c.period_paid),
          remaining_balance: balance,
          is_paid_off: balance <= 0,
          last_operation_at: c.last_operation_at,
        };
      }),
      operations: operations.map((o) => ({ ...o, amount: round2(o.amount) })),
    });
  } catch (error) {
    console.error('Get retail debt history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/retail-debtors/:id
app.get('/api/retail-debtors/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // First get the debtor info by ID to get customer_name
    const [debtorInfo] = await db.execute(`
      SELECT customer_name, phone, store_id
      FROM retail_debtors 
      WHERE id = ?
    `, [id]);

    if (debtorInfo.length === 0) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    const debtor = debtorInfo[0];

    // Restrict access for non-admins to their store
    if (req.user.role !== 'ADMIN' && debtor.store_id !== req.userStoreId) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    // Get aggregated stats for all debtors with this customer_name
    const [debtorStats] = await db.execute(`
      SELECT
        rd.customer_name,
        rd.phone,
        rd.store_id,
        MIN(rd.created_at) as created_at,
        MAX(rd.debt_deadline) as debt_deadline,
        MAX(rd.is_blacklisted) as is_blacklisted,
        MAX(rd.blacklist_reason) as blacklist_reason,
        SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) as total_debt,
        SUM(CASE WHEN ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END) as total_paid,
        (SUM(CASE WHEN ro.type = 'DEBT' THEN ro.amount ELSE 0 END) -
         SUM(CASE WHEN ro.type IN ('PAYMENT','RETURN') THEN ro.amount ELSE 0 END)) as remaining_balance,
        CASE WHEN MAX(rd.debt_deadline) IS NOT NULL AND MAX(rd.debt_deadline) < CURDATE() THEN 1 ELSE 0 END as is_overdue
      FROM retail_debtors rd
      LEFT JOIN retail_operations ro ON rd.id = ro.retail_debtor_id
      WHERE rd.customer_name = ? AND rd.store_id = ?
      GROUP BY rd.customer_name, rd.phone, rd.store_id
    `, [debtor.customer_name, debtor.store_id]);

    // Получаем историю операций для всех должников с этим именем
    const [operations] = await db.execute(`
      SELECT 
        ro.id,
        ro.type,
        ro.amount,
        ro.description,
        ro.created_at,
        s.id as sale_id,
        s.total_amount as sale_amount
      FROM retail_operations ro
      LEFT JOIN sales s ON ro.sale_id = s.id
      WHERE ro.retail_debtor_id IN (
        SELECT id FROM retail_debtors 
        WHERE customer_name = ? AND store_id = ?
      )
      ORDER BY ro.created_at DESC
    `, [debtor.customer_name, debtor.store_id]);

    res.json({
      ...debtorStats[0],
      operations
    });
  } catch (error) {
    console.error('Get retail debtor error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/retail-debtors/:id/payments
app.post('/api/retail-debtors/:id/payments', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, description } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }

    // Проверяем существует ли должник и доступность для пользователя
    const [debtor] = await db.execute(
      'SELECT id, store_id FROM retail_debtors WHERE id = ?', [id]
    );

    if (debtor.length === 0) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    if (req.user.role !== 'ADMIN' && debtor[0].store_id !== req.userStoreId) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    // Создаем операцию оплаты
    const [result] = await db.execute(
      'INSERT INTO retail_operations (retail_debtor_id, amount, type, description) VALUES (?, ?, ?, ?)',
      [id, amount, 'PAYMENT', description || null]
    );

    res.status(201).json({
      id: result.insertId,
      retail_debtor_id: id,
      amount,
      type: 'PAYMENT',
      description,
      message: 'Payment recorded successfully'
    });
  } catch (error) {
    console.error('Record retail payment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/retail-debtors/:id/operations
app.get('/api/retail-debtors/:id/operations', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [operations] = await db.execute(`
      SELECT 
        ro.id,
        ro.type,
        ro.amount,
        ro.description,
        ro.created_at,
        s.id as sale_id,
        s.total_amount as sale_amount
      FROM retail_operations ro
      LEFT JOIN sales s ON ro.sale_id = s.id
      WHERE ro.retail_debtor_id = ?
      ORDER BY ro.created_at DESC
    `, [id]);

    res.json(operations);
  } catch (error) {
    console.error('Get retail operations error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/retail-debtors/:id/deadline
app.patch('/api/retail-debtors/:id/deadline', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { debt_deadline } = req.body;

    if (!debt_deadline) {
      return res.status(400).json({ error: 'debt_deadline is required' });
    }

    const deadlineDate = new Date(debt_deadline);
    if (isNaN(deadlineDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date format' });
    }

    const [debtorInfo] = await db.execute(
      'SELECT customer_name, phone, store_id FROM retail_debtors WHERE id = ?', [id]
    );

    if (debtorInfo.length === 0) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    const debtor = debtorInfo[0];

    if (req.user.role !== 'ADMIN' && debtor.store_id !== req.userStoreId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await db.execute(
      'UPDATE retail_debtors SET debt_deadline = ? WHERE customer_name = ? AND store_id = ?',
      [debt_deadline, debtor.customer_name, debtor.store_id]
    );

    res.json({ message: 'Deadline updated successfully', debt_deadline });
  } catch (error) {
    console.error('Update deadline error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/retail-debtors/blacklist-direct — add person to blacklist without a debt
app.post('/api/retail-debtors/blacklist-direct', authMiddleware, async (req, res) => {
  try {
    const { customer_name, phone, blacklist_reason, store_id } = req.body;

    if (!customer_name || !customer_name.trim()) {
      return res.status(400).json({ error: 'customer_name is required' });
    }

    let actualStoreId = store_id;
    if (req.user.role !== 'ADMIN') {
      actualStoreId = req.userStoreId;
    } else if (!actualStoreId) {
      return res.status(400).json({ error: 'store_id is required for admin' });
    }

    // Check if a record already exists for this name+store
    const [existing] = await db.execute(
      'SELECT id FROM retail_debtors WHERE customer_name = ? AND store_id = ? LIMIT 1',
      [customer_name.trim(), actualStoreId]
    );

    if (existing.length > 0) {
      // Update existing record(s) to blacklisted
      await db.execute(
        'UPDATE retail_debtors SET is_blacklisted = 1, blacklist_reason = ? WHERE customer_name = ? AND store_id = ?',
        [blacklist_reason || null, customer_name.trim(), actualStoreId]
      );
      return res.json({ message: 'Debtor added to blacklist', id: existing[0].id });
    }

    // Create a new record with is_blacklisted = 1 (no debt operations)
    const [result] = await db.execute(
      'INSERT INTO retail_debtors (customer_name, phone, store_id, is_blacklisted, blacklist_reason) VALUES (?, ?, ?, 1, ?)',
      [customer_name.trim(), phone || null, actualStoreId, blacklist_reason || null]
    );

    res.status(201).json({ message: 'Added to blacklist', id: result.insertId });
  } catch (error) {
    console.error('Add to blacklist direct error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/retail-debtors/:id/blacklist
app.patch('/api/retail-debtors/:id/blacklist', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { is_blacklisted, blacklist_reason } = req.body;

    if (is_blacklisted === undefined || is_blacklisted === null) {
      return res.status(400).json({ error: 'is_blacklisted is required' });
    }

    const [debtorInfo] = await db.execute(
      'SELECT customer_name, phone, store_id FROM retail_debtors WHERE id = ?', [id]
    );

    if (debtorInfo.length === 0) {
      return res.status(404).json({ error: 'Retail debtor not found' });
    }

    const debtor = debtorInfo[0];

    if (req.user.role !== 'ADMIN' && debtor.store_id !== req.userStoreId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const blacklistValue = is_blacklisted ? 1 : 0;
    const reasonValue = blacklistValue === 1 ? (blacklist_reason || null) : null;

    await db.execute(
      'UPDATE retail_debtors SET is_blacklisted = ?, blacklist_reason = ? WHERE customer_name = ? AND store_id = ?',
      [blacklistValue, reasonValue, debtor.customer_name, debtor.store_id]
    );

    res.json({
      message: blacklistValue === 1 ? 'Debtor added to blacklist' : 'Debtor removed from blacklist',
      is_blacklisted: blacklistValue
    });
  } catch (error) {
    console.error('Toggle blacklist error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/customers/:customerId/operations
// Modified to make customerId optional - if not provided, returns operations for all customers in specified store
app.get('/api/customers/:customerId/operations', authMiddleware, async (req, res) => {
  try {
    const { customerId } = req.params;
    const { store_id, type, month, year } = req.query;

    // If customerId is provided, verify customer exists
    let customer = null;
    if (customerId && customerId !== 'undefined' && customerId !== 'null') {
      const [customerResult] = await db.execute('SELECT id, full_name, phone, balance FROM customers WHERE id = ?', [customerId]);
      if (customerResult.length === 0) {
        return res.status(404).json({ error: 'Customer not found' });
      }
      customer = customerResult[0];
    }

    // Require store_id when no customer specified
    if (!customerId && !store_id) {
      return res.status(400).json({ error: 'store_id is required when no customer specified' });
    }

    // Build query based on filters - includes both customer_operations and returns
    let query = `
      SELECT * FROM (
        SELECT 
          co.id, 
          co.customer_id, 
          c.full_name as customer_name, 
          co.store_id, 
          s.name as store_name, 
          co.sale_id, 
          co.sum, 
          co.type, 
          co.date,
          'operation' as source
        FROM customer_operations co
        LEFT JOIN customers c ON co.customer_id = c.id
        LEFT JOIN stores s ON co.store_id = s.id
        
        UNION ALL
        
        SELECT 
          r.id, 
          r.customer_id, 
          c.full_name as customer_name, 
          r.store_id, 
          s.name as store_name, 
          r.sale_id, 
          r.total_amount as sum, 
          'RETURN' as type, 
          r.created_at as date,
          'return' as source
        FROM returns r
        LEFT JOIN customers c ON r.customer_id = c.id
        LEFT JOIN stores s ON r.store_id = s.id
      ) as operations
    `;

    const queryParams = [];
    const conditions = [];

    // Add customer filter if provided
    if (customerId && customerId !== 'undefined' && customerId !== 'null') {
      conditions.push('customer_id = ?');
      queryParams.push(customerId);
    }

    // Add store filter if provided
    if (store_id) {
      conditions.push('store_id = ?');
      queryParams.push(store_id);
    }

    // Add type filter if provided
    if (type) {
      conditions.push('type = ?');
      queryParams.push(type);
    }

    // Add date filtering if month and/or year are provided
    if (month && year) {
      conditions.push('(MONTH(date) = ? AND YEAR(date) = ?)');
      queryParams.push(parseInt(month), parseInt(year));
    } else if (month) {
      conditions.push('MONTH(date) = ?');
      queryParams.push(parseInt(month));
    } else if (year) {
      conditions.push('YEAR(date) = ?');
      queryParams.push(parseInt(year));
    }

    // Add WHERE clause if there are conditions
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY date DESC';

    const [operations] = await db.execute(query, queryParams);

    const response = {
      operations: operations
    };

    // Include customer info only if specific customer was requested
    if (customer) {
      response.customer = customer;
    }

    // Include store info if store_id was specified
    if (store_id) {
      const [storeResult] = await db.execute('SELECT id, name FROM stores WHERE id = ?', [store_id]);
      if (storeResult.length > 0) {
        response.store = storeResult[0];
      }
    }

    res.json(response);
  } catch (error) {
    console.error('Get customer operations error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/customers/:id/update-balance
app.post('/api/customers/:id/update-balance', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, operation, reason } = req.body; // operation: 'add' or 'subtract'

    if (!amount || !operation) {
      return res.status(400).json({ error: 'Amount and operation are required' });
    }

    // Get current balance
    const [currentCustomer] = await db.execute('SELECT balance FROM customers WHERE id = ? AND status = 1', [id]);

    if (currentCustomer.length === 0) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    let newBalance;
    if (operation === 'add') {
      newBalance = parseFloat(currentCustomer[0].balance) + parseFloat(amount);
    } else if (operation === 'subtract') {
      newBalance = parseFloat(currentCustomer[0].balance) - parseFloat(amount);
    } else {
      return res.status(400).json({ error: 'Operation must be "add" or "subtract"' });
    }

    // Update balance
    await db.execute('UPDATE customers SET balance = ? WHERE id = ?', [newBalance, id]);

    res.json({
      id,
      new_balance: newBalance,
      message: 'Customer balance updated successfully'
    });
  } catch (error) {
    console.error('Update customer balance error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Sales Management Routes

// POST /api/sales/drafts - Save sale as draft
app.post('/api/sales/drafts', authMiddleware, async (req, res) => {
  try {
    const { store_id, warehouse_id, customer_id, customer_name, phone, items, payment_status = 'UNPAID', notes } = req.body;

    // Validate required fields
    if (!store_id || !warehouse_id) {
      return res.status(400).json({ error: 'Store ID and Warehouse ID are required' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    // Calculate total amount
    const total_amount = items.reduce((sum, item) => sum + (parseFloat(item.unit_price) * toQty(item.quantity)), 0);

    // Get user's store_id for security
    const userStoreId = req.user.role === 'ADMIN' ? store_id : req.user.store_id;
    if (userStoreId !== parseInt(store_id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const [result] = await db.execute(
      `INSERT INTO sale_drafts (user_id, store_id, warehouse_id, customer_id, customer_name, phone, items, total_amount, payment_status, notes) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, userStoreId, warehouse_id, customer_id || null, customer_name || null, phone || null, 
       JSON.stringify(items), total_amount, payment_status, notes || null]
    );

    res.status(201).json({
      id: result.insertId,
      message: 'Sale draft saved successfully',
      draft: {
        id: result.insertId,
        store_id: userStoreId,
        warehouse_id: parseInt(warehouse_id),
        customer_id: customer_id || null,
        customer_name: customer_name || null,
        phone: phone || null,
        items: items,
        total_amount: parseFloat(total_amount.toFixed(2)),
        payment_status: payment_status,
        notes: notes || null
      }
    });
  } catch (error) {
    console.error('Save sale draft error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/sales/drafts - Get user's last sale draft, or all drafts for a customer
app.get('/api/sales/drafts', authMiddleware, async (req, res) => {
  try {
    const userStoreId = req.user.role === 'ADMIN' ? req.query.store_id : req.user.store_id;
    const { customer_id } = req.query;
    const conditions = ['sd.user_id = ?'];
    const params = [req.user.id];

    if (userStoreId) {
      const parsedStoreId = parseInt(userStoreId, 10);
      if (!Number.isFinite(parsedStoreId)) {
        return res.status(400).json({ error: 'Invalid store_id' });
      }
      conditions.push('sd.store_id = ?');
      params.push(parsedStoreId);
    }

    if (customer_id !== undefined) {
      const parsedCustomerId = parseInt(customer_id, 10);
      if (!Number.isFinite(parsedCustomerId)) {
        return res.status(400).json({ error: 'Invalid customer_id' });
      }
      conditions.push('sd.customer_id = ?');
      params.push(parsedCustomerId);
    }

    const [drafts] = await db.execute(
      `SELECT sd.id, sd.store_id, sd.warehouse_id, sd.customer_id, sd.customer_name, sd.phone, 
              sd.items, sd.total_amount, sd.payment_status, sd.notes, sd.created_at, sd.updated_at,
              s.name as store_name, w.name as warehouse_name
       FROM sale_drafts sd
       LEFT JOIN stores s ON sd.store_id = s.id
       LEFT JOIN warehouses w ON sd.warehouse_id = w.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY sd.updated_at DESC
       ${customer_id !== undefined ? '' : 'LIMIT 1'}`,
      params
    );

    // Parse items JSON for each draft
    const formattedDrafts = drafts.map(draft => ({
      ...draft,
      items: JSON.parse(draft.items)
    }));

    if (customer_id !== undefined) {
      return res.json(formattedDrafts);
    }

    res.json(formattedDrafts[0] || null);
  } catch (error) {
    console.error('Get sale drafts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/sales/drafts/:id - Delete sale draft
app.delete('/api/sales/drafts/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [result] = await db.execute(
      'DELETE FROM sale_drafts WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Draft not found' });
    }

    res.json({ message: 'Sale draft deleted successfully' });
  } catch (error) {
    console.error('Delete sale draft error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/sales
app.post('/api/sales', authMiddleware, async (req, res) => {
  try {
    const { customer_id, store_id, items, payment_status = 'DEBT' } = req.body;

    // Validate required fields
    if (!store_id) {
      return res.status(400).json({ error: 'Store ID is required' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    // Validate payment status
    if (payment_status !== 'PAID' && payment_status !== 'DEBT') {
      return res.status(400).json({ error: 'Payment status must be either PAID or DEBT' });
    }

    // Validate each item
    for (const item of items) {
      if (!item.product_id || !(toQty(item.quantity) > 0) || !item.unit_price) {
        return res.status(400).json({ error: 'Each item must have product_id, quantity, and unit_price' });
      }
    }

    // Check if store exists and get its warehouse
    const [store] = await db.execute(
      'SELECT id, warehouse_id FROM stores WHERE id = ? AND is_active = 1',
      [store_id]
    );

    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found or inactive' });
    }

    const storeWarehouseId = store[0].warehouse_id;

    // A registered customer must be active (not soft-deleted)
    if (customer_id) {
      const [activeCustomer] = await db.execute('SELECT id FROM customers WHERE id = ? AND status = 1', [customer_id]);
      if (activeCustomer.length === 0) {
        return res.status(400).json({ error: 'Customer not found' });
      }
    }

    // Handle retail customer logic
    let customerId = customer_id;
    let isRetailDebt = false;

    if (!customerId && payment_status === 'DEBT') {
      // This is a retail customer taking debt - we'll create retail debtor record
      isRetailDebt = true;
      // Customer ID remains NULL for retail debt sales
    }
    // For regular retail cash sales, customer_id remains NULL

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Calculate total amount
      const total_amount = items.reduce((sum, item) => sum + (parseFloat(item.unit_price) * toQty(item.quantity)), 0);

      // Create sale with store_id, warehouse_id, and payment_status
      // customer_id can be NULL for retail sales
      const [saleResult] = await connection.execute(
        'INSERT INTO sales (customer_id, store_id, warehouse_id, total_amount, payment_status, created_by) VALUES (?, ?, ?, ?, ?, ?)',
        [customerId || null, store_id, storeWarehouseId, total_amount, payment_status, req.user.id]
      );
      const saleId = saleResult.insertId;

      // Process each item in the sale
      for (const item of items) {
        const totalPrice = parseFloat(item.unit_price) * toQty(item.quantity);

        // Verify product exists before inserting sale item
        const [productCheck] = await connection.execute(
          'SELECT id FROM products WHERE id = ? AND status = 1',
          [item.product_id]
        );

        if (productCheck.length === 0) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({
            error: `Product with ID ${item.product_id} not found`
          });
        }

        // Insert sale item
        await connection.execute(
          'INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price) VALUES (?, ?, ?, ?, ?)',
          [saleId, item.product_id, toQty(item.quantity), item.unit_price, totalPrice]
        );

        // Update warehouse stock - only from the specific store's warehouse
        const [stockRows] = await connection.execute(
          'SELECT id, total_pieces FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ? FOR UPDATE',
          [storeWarehouseId, item.product_id]
        );

        if (stockRows.length > 0) {
          const stockRow = stockRows[0];
          const requestedQuantity = toQty(item.quantity);

          // Check if we have enough stock in this specific warehouse
          if (requestedQuantity > stockRow.total_pieces) {
            // Not enough stock
            await connection.rollback();
            connection.release();
            return res.status(400).json({
              error: `Not enough stock for product ID: ${item.product_id} in store warehouse. Requested: ${requestedQuantity}, Available: ${stockRow.total_pieces}`
            });
          }

          // Deduct from this warehouse only
          const newTotalPieces = roundQty(stockRow.total_pieces - requestedQuantity);

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ? WHERE id = ?',
            [newTotalPieces, stockRow.id]
          );
        } else {
          // No stock found for this product in this warehouse
          await connection.rollback();
          connection.release();
          return res.status(400).json({
            error: `Not enough stock for product ID: ${item.product_id} in store warehouse`
          });
        }
      }

      // Handle retail debt creation if needed
      if (isRetailDebt) {
        const { customer_name, phone, debt_deadline } = req.body;

        if (!customer_name) {
          await connection.rollback();
          connection.release();
          return res.status(400).json({ error: 'Customer name is required for retail debt sales' });
        }

        // Validate debt_deadline format if provided
        let validatedDeadline = null;
        if (debt_deadline) {
          const deadlineDate = new Date(debt_deadline);
          if (!isNaN(deadlineDate.getTime())) {
            validatedDeadline = debt_deadline;
          }
        }

        // Create retail debtor (associate with sale's store)
        const [debtorResult] = await connection.execute(
          'INSERT INTO retail_debtors (customer_name, phone, store_id, debt_deadline) VALUES (?, ?, ?, ?)',
          [customer_name, phone || null, store_id || null, validatedDeadline]
        );

        const debtorId = debtorResult.insertId;

        // Create retail operation for the debt
        await connection.execute(
          'INSERT INTO retail_operations (retail_debtor_id, sale_id, amount, type) VALUES (?, ?, ?, ?)',
          [debtorId, saleId, total_amount, 'DEBT']
        );

        // Commit transaction
        await connection.commit();
        connection.release();

        return res.status(201).json({
          id: saleId,
          retail_debtor_id: debtorId,
          customer_name: customer_name,
          phone: phone || null,
          amount: total_amount,
          message: 'Sale created successfully with retail debt record'
        });
      }

      // Update customer balance based on payment status and log the operation
      // Only for registered customers (not retail)
      if (!isRetailDebt && customerId && payment_status === 'DEBT') {
        // If it's debt, decrease customer balance (they owe money)
        await connection.execute(
          'UPDATE customers SET balance = balance - ? WHERE id = ?',
          [total_amount, customerId]
        );

        // Log the debt operation
        await connection.execute(
          'INSERT INTO customer_operations (customer_id, store_id, sale_id, sum, type) VALUES (?, ?, ?, ?, ?)',
          [customerId, store_id, saleId, total_amount, 'DEBT']
        );
      } else if (!isRetailDebt && customerId) {
        // If it's paid, don't change the balance (assuming payment was made separately)
        // Only for registered customers with valid ID
        // Log the paid operation
        await connection.execute(
          'INSERT INTO customer_operations (customer_id, store_id, sale_id, sum, type) VALUES (?, ?, ?, ?, ?)',
          [customerId, store_id, saleId, total_amount, 'PAID']
        );
      }

      // Commit transaction for regular sales
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: saleId,
        message: 'Sale created successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Create sale error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/sales
app.get('/api/sales', authMiddleware, async (req, res) => {
  try {
    const { store_id } = req.query;
    // Integers only: these values are inlined into the SQL below
    const toInt = (v) => (v === undefined || v === '' ? undefined : parseInt(v, 10) || undefined);
    const day = toInt(req.query.day);
    const month = toInt(req.query.month);
    const year = toInt(req.query.year);
    // include_customers=1 → also sales to registered customers, their returns and debt payments.
    // Every row has channel: 'RETAIL' or 'CUSTOMER'.
    const includeCustomers = req.query.include_customers === '1' || req.query.include_customers === 'true';

    // Return retail sales + debt payments + retail cash returns
    // This combines:
    // 1. Retail sales (customer_id IS NULL)
    // 2. Debt payment/return operations from retail_operations
    // 3. Retail cash returns (customer_id IS NULL AND retail_debtor_id IS NULL)

    let dateCondition = '';
    let dateConditions = [];

    if (day && month && year) {
      const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      dateCondition = ` AND DATE(created_at) = '${dateStr}'`;
      dateConditions = [dateStr, dateStr, dateStr];
    } else if (month && year) {
      dateCondition = ` AND YEAR(created_at) = ${parseInt(year)} AND MONTH(created_at) = ${parseInt(month)}`;
      dateConditions = [parseInt(year), parseInt(month), parseInt(year), parseInt(month), parseInt(year), parseInt(month)];
    } else if (year) {
      dateCondition = ` AND YEAR(created_at) = ${parseInt(year)}`;
      dateConditions = [parseInt(year), parseInt(year), parseInt(year)];
    }

    let storeCondition = store_id ? ` AND s.store_id = ${parseInt(store_id)}` : '';
    let storeConditionDebtor = store_id ? ` AND rd.store_id = ${parseInt(store_id)}` : '';
    let storeConditionReturn = store_id ? ` AND r.store_id = ${parseInt(store_id)}` : '';

    // " AND <col> ..." for the selected day / month / year
    const dateFilter = (col) =>
      day && month && year
        ? ` AND DATE(${col}) = '${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}'`
        : month && year
          ? ` AND YEAR(${col}) = ${year} AND MONTH(${col}) = ${month}`
          : year
            ? ` AND YEAR(${col}) = ${year}`
            : '';
    const storeFilter = (col) => (store_id ? ` AND ${col} = ${parseInt(store_id, 10) || 0}` : '');

    // Registered customers: sales, returns and payments of their debts
    const customerParts = `
        UNION ALL

        SELECT
          'SALE' as type,
          s.id as transaction_id,
          NULL as retail_debtor_id,
          s.total_amount as amount,
          s.payment_status,
          s.created_at,
          s.created_by,
          u.login as created_by_name,
          s.store_id,
          st.name as store_name,
          s.warehouse_id,
          w.name as warehouse_name,
          c.full_name as customer_name,
          c.phone,
          'CUSTOMER' as channel
        FROM sales s
        JOIN customers c ON c.id = s.customer_id
        LEFT JOIN stores st ON s.store_id = st.id
        LEFT JOIN warehouses w ON s.warehouse_id = w.id
        JOIN users u ON s.created_by = u.id
        WHERE 1 = 1${storeFilter('s.store_id')}${dateFilter('s.created_at')}

        UNION ALL

        SELECT
          'PAYMENT' as type,
          co.id as transaction_id,
          NULL as retail_debtor_id,
          co.sum as amount,
          'PAID' as payment_status,
          co.date as created_at,
          NULL as created_by,
          NULL as created_by_name,
          co.store_id,
          NULL as store_name,
          NULL as warehouse_id,
          NULL as warehouse_name,
          c.full_name as customer_name,
          c.phone,
          'CUSTOMER' as channel
        FROM customer_operations co
        JOIN customers c ON c.id = co.customer_id
        WHERE co.type = 'PAYMENT'${storeFilter('co.store_id')}${dateFilter('co.date')}

        UNION ALL

        SELECT
          'RETURN' as type,
          r.id as transaction_id,
          NULL as retail_debtor_id,
          r.total_amount as amount,
          'REFUND' as payment_status,
          r.created_at,
          r.created_by,
          u.login as created_by_name,
          r.store_id,
          st.name as store_name,
          r.warehouse_id,
          w.name as warehouse_name,
          c.full_name as customer_name,
          c.phone,
          'CUSTOMER' as channel
        FROM returns r
        JOIN customers c ON c.id = r.customer_id
        LEFT JOIN stores st ON r.store_id = st.id
        LEFT JOIN warehouses w ON r.warehouse_id = w.id
        JOIN users u ON r.created_by = u.id
        WHERE 1 = 1${storeFilter('r.store_id')}${dateFilter('r.created_at')}
    `;

    let query = `
      SELECT * FROM (
        SELECT 
          'SALE' as type,
          s.id as transaction_id,
          NULL as retail_debtor_id,
          s.total_amount as amount,
          s.payment_status,
          s.created_at,
          s.created_by,
          u.login as created_by_name,
          s.store_id,
          st.name as store_name,
          s.warehouse_id,
          w.name as warehouse_name,
          NULL as customer_name,
          NULL as phone,
          'RETAIL' as channel
        FROM sales s
        LEFT JOIN stores st ON s.store_id = st.id
        LEFT JOIN warehouses w ON s.warehouse_id = w.id
        JOIN users u ON s.created_by = u.id
        WHERE s.customer_id IS NULL${storeCondition}${day && month && year ? ` AND DATE(s.created_at) = '${dateConditions[0]}'` : (month && year ? ` AND YEAR(s.created_at) = ${dateConditions[0]} AND MONTH(s.created_at) = ${dateConditions[1]}` : (year ? ` AND YEAR(s.created_at) = ${dateConditions[0]}` : ''))}
        
        UNION ALL
        
        SELECT 
          ro.type as type,
          ro.id as transaction_id,
          ro.retail_debtor_id,
          ro.amount,
          'PAID' as payment_status,
          ro.created_at,
          NULL as created_by,
          NULL as created_by_name,
          rd.store_id as store_id,
          NULL as store_name,
          NULL as warehouse_id,
          NULL as warehouse_name,
          rd.customer_name,
          rd.phone,
          'RETAIL' as channel
        FROM retail_operations ro
        JOIN retail_debtors rd ON ro.retail_debtor_id = rd.id
        WHERE ro.type IN ('PAYMENT','RETURN')${storeConditionDebtor}${day && month && year ? ` AND DATE(ro.created_at) = '${dateConditions[0]}'` : (month && year ? ` AND YEAR(ro.created_at) = ${dateConditions[0]} AND MONTH(ro.created_at) = ${dateConditions[1]}` : (year ? ` AND YEAR(ro.created_at) = ${dateConditions[0]}` : ''))}
        
        UNION ALL
        
        SELECT 
          'RETURN' as type,
          r.id as transaction_id,
          NULL as retail_debtor_id,
          r.total_amount as amount,
          'REFUND' as payment_status,
          r.created_at,
          r.created_by,
          u.login as created_by_name,
          r.store_id,
          st.name as store_name,
          r.warehouse_id,
          w.name as warehouse_name,
          NULL as customer_name,
          NULL as phone,
          'RETAIL' as channel
        FROM returns r
        LEFT JOIN stores st ON r.store_id = st.id
        LEFT JOIN warehouses w ON r.warehouse_id = w.id
        JOIN users u ON r.created_by = u.id
        WHERE r.customer_id IS NULL AND r.retail_debtor_id IS NULL${storeConditionReturn}${day && month && year ? ` AND DATE(r.created_at) = '${dateConditions[0]}'` : (month && year ? ` AND YEAR(r.created_at) = ${dateConditions[0]} AND MONTH(r.created_at) = ${dateConditions[1]}` : (year ? ` AND YEAR(r.created_at) = ${dateConditions[0]}` : ''))}
        ${includeCustomers ? customerParts : ''}
      ) as transactions
      ORDER BY created_at DESC
    `;

    const [rows] = await db.execute(query);

    res.json(rows);
  } catch (error) {
    console.error('Get sales error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Chart helpers: shared by the store income chart and the overall sales statistics ----

const round2 = (n) => Math.round(n * 100) / 100;

// Period from ?year=&month= : [start, end), bucket key format and every bucket key (zeros included).
// With month → one bucket per day, otherwise one per month of the year.
const chartPeriod = (query) => {
  const year = parseInt(query.year, 10) || new Date().getFullYear();
  const monthRaw = parseInt(query.month, 10);
  const month = monthRaw >= 1 && monthRaw <= 12 ? monthRaw : null;
  const pad = (n) => String(n).padStart(2, '0');
  const start = month ? `${year}-${pad(month)}-01` : `${year}-01-01`;
  const end = month
    ? (month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`)
    : `${year + 1}-01-01`;
  const buckets = [];
  if (month) {
    const days = new Date(year, month, 0).getDate();
    for (let d = 1; d <= days; d++) buckets.push(`${year}-${pad(month)}-${pad(d)}`);
  } else {
    for (let m = 1; m <= 12; m++) buckets.push(`${year}-${pad(m)}`);
  }
  return { year, month, start, end, buckets, keyFormat: month ? '%Y-%m-%d' : '%Y-%m', granularity: month ? 'day' : 'month' };
};

// Money actually received: cash sales (payment_status = 'PAID') + payments of debts for goods
// (customer_operations PAYMENT and retail_operations PAYMENT). Resellers are not included.
// storeId = null → all stores.
const getIncomeChartItems = async (p, storeId) => {
  const [cashRows] = await db.query(
    `SELECT DATE_FORMAT(created_at, ?) AS bucket, SUM(total_amount) AS amount, COUNT(*) AS cnt
     FROM sales
     WHERE (? IS NULL OR store_id = ?) AND payment_status = 'PAID' AND created_at >= ? AND created_at < ?
     GROUP BY bucket`,
    [p.keyFormat, storeId, storeId, p.start, p.end]
  );
  const [customerPayRows] = await db.query(
    `SELECT DATE_FORMAT(date, ?) AS bucket, SUM(sum) AS amount, COUNT(*) AS cnt
     FROM customer_operations
     WHERE (? IS NULL OR store_id = ?) AND type = 'PAYMENT' AND date >= ? AND date < ?
     GROUP BY bucket`,
    [p.keyFormat, storeId, storeId, p.start, p.end]
  );
  const [retailPayRows] = await db.query(
    `SELECT DATE_FORMAT(ro.created_at, ?) AS bucket, SUM(ro.amount) AS amount, COUNT(*) AS cnt
     FROM retail_operations ro
     JOIN retail_debtors rd ON rd.id = ro.retail_debtor_id
     WHERE (? IS NULL OR rd.store_id = ?) AND ro.type = 'PAYMENT' AND ro.created_at >= ? AND ro.created_at < ?
     GROUP BY bucket`,
    [p.keyFormat, storeId, storeId, p.start, p.end]
  );
  // Retail cash returns (no customer, no retail debtor): money given back from the till
  const [cashReturnRows] = await db.query(
    `SELECT DATE_FORMAT(created_at, ?) AS bucket, SUM(total_amount) AS amount
     FROM returns
     WHERE (? IS NULL OR store_id = ?) AND customer_id IS NULL AND retail_debtor_id IS NULL
       AND created_at >= ? AND created_at < ?
     GROUP BY bucket`,
    [p.keyFormat, storeId, storeId, p.start, p.end]
  );

  const byBucket = new Map(
    p.buckets.map((key) => [key, { key, cash: 0, debt_payments: 0, cash_count: 0, payments_count: 0 }])
  );
  for (const r of cashRows) {
    const b = byBucket.get(r.bucket);
    if (b) { b.cash += Number(r.amount); b.cash_count += Number(r.cnt); }
  }
  for (const r of [...customerPayRows, ...retailPayRows]) {
    const b = byBucket.get(r.bucket);
    if (b) { b.debt_payments += Number(r.amount); b.payments_count += Number(r.cnt); }
  }
  for (const r of cashReturnRows) {
    const b = byBucket.get(r.bucket);
    if (b) b.cash -= Number(r.amount);
  }
  return [...byBucket.values()].map((b) => ({
    ...b,
    cash: round2(b.cash),
    debt_payments: round2(b.debt_payments),
    total: round2(b.cash + b.debt_payments),
  }));
};

// GET /api/sales/statistics?year=&month=&store_id=&mode=sales|income  (admin only)
// mode=sales (default) — turnover: every sale by its total_amount, split into paid at once and sold on debt;
//                        returns of the period are reported separately and subtracted in totals.net.
// mode=income          — money received: cash sales − retail cash returns + debt payments (same numbers as the store chart).
// Items always have the same shape: key, first, second, total, first_count, second_count.
app.get('/api/sales/statistics', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Access denied' });
    }
    const mode = req.query.mode === 'income' ? 'income' : 'sales';
    const storeRaw = parseInt(req.query.store_id, 10);
    const storeId = Number.isInteger(storeRaw) && storeRaw > 0 ? storeRaw : null;
    const p = chartPeriod(req.query);

    let items;
    let returns = null;
    if (mode === 'income') {
      items = (await getIncomeChartItems(p, storeId)).map((b) => ({
        key: b.key, first: b.cash, second: b.debt_payments, total: b.total,
        first_count: b.cash_count, second_count: b.payments_count,
      }));
    } else {
      const [rows] = await db.query(
        `SELECT DATE_FORMAT(created_at, ?) AS bucket, payment_status, SUM(total_amount) AS amount, COUNT(*) AS cnt
         FROM sales
         WHERE (? IS NULL OR store_id = ?) AND created_at >= ? AND created_at < ?
         GROUP BY bucket, payment_status`,
        [p.keyFormat, storeId, storeId, p.start, p.end]
      );
      const byBucket = new Map(
        p.buckets.map((key) => [key, { key, first: 0, second: 0, first_count: 0, second_count: 0 }])
      );
      for (const r of rows) {
        const b = byBucket.get(r.bucket);
        if (!b) continue;
        if (r.payment_status === 'PAID') { b.first += Number(r.amount); b.first_count += Number(r.cnt); }
        else { b.second += Number(r.amount); b.second_count += Number(r.cnt); }
      }
      items = [...byBucket.values()].map((b) => ({
        ...b, first: round2(b.first), second: round2(b.second), total: round2(b.first + b.second),
      }));

      const [[ret]] = await db.query(
        `SELECT COALESCE(SUM(total_amount), 0) AS amount, COUNT(*) AS cnt
         FROM returns
         WHERE (? IS NULL OR store_id = ?) AND created_at >= ? AND created_at < ?`,
        [storeId, storeId, p.start, p.end]
      );
      returns = { amount: round2(Number(ret.amount)), count: Number(ret.cnt) };
    }

    const sum = (f) => items.reduce((s, i) => s + i[f], 0);
    const total = round2(sum('total'));
    res.json({
      mode,
      store_id: storeId,
      year: p.year,
      month: p.month,
      granularity: p.granularity,
      totals: {
        first: round2(sum('first')),
        second: round2(sum('second')),
        total,
        first_count: sum('first_count'),
        second_count: sum('second_count'),
        net: returns ? round2(total - returns.amount) : total,
      },
      returns,
      items,
    });
  } catch (error) {
    console.error('Get sales statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/statistics/overview?year=&month=&store_id=  (admin only)
// year=all → all time. Period figures: receipts, sales, returns, debt sales (карз), payments, profit, expenses.
// Current figures (ignore the period): debts owed to us, what we owe suppliers and delivery drivers, stock value.
// store_id filters sales, returns, customer payments and debts by store; receipts and stock by the store's
// warehouse. Suppliers and drivers are company-wide and ignore store_id.
// Money: somoni, except suppliers (each supplier's own currency) and drivers (USD, as entered).
app.get('/api/statistics/overview', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Access denied' });
    }
    const allTime = req.query.year === 'all';
    const p = allTime ? null : chartPeriod(req.query);
    const storeRaw = parseInt(req.query.store_id, 10);
    const storeId = Number.isInteger(storeRaw) && storeRaw > 0 ? storeRaw : null;

    let warehouseId = null;
    if (storeId) {
      const [[store]] = await db.query('SELECT warehouse_id FROM stores WHERE id = ?', [storeId]);
      if (!store) return res.status(404).json({ error: 'Store not found' });
      warehouseId = store.warehouse_id;
    }

    // " AND col >= ? AND col < ?" for the period, " AND col = ?" for store / warehouse; empty when not filtered
    const per = (col) => (p ? [` AND ${col} >= ? AND ${col} < ?`, [p.start, p.end]] : ['', []]);
    const eq = (col, v) => (v ? [` AND ${col} = ?`, [v]] : ['', []]);
    const where = (...conds) => [conds.map((c) => c[0]).join(''), conds.flatMap((c) => c[1])];
    const num = (v) => Number(v) || 0;

    // Receipts of the period, valued at cost in somoni
    const [rw, rp] = where(per('sr.created_at'), eq('sr.warehouse_id', storeId ? warehouseId : null));
    const [[rcp]] = await db.query(
      `SELECT COUNT(DISTINCT sr.id) AS cnt,
         SUM((${RECEIPT_ITEM_COST_SQL}) * sri.total_pieces) AS amount,
         SUM(CASE WHEN (${RECEIPT_ITEM_COST_SQL}) IS NULL THEN 1 ELSE 0 END) AS lines_without_cost,
         SUM((${RECEIPT_ITEM_USD_SQL}) * sri.total_pieces) AS amount_usd,
         SUM(CASE WHEN (${RECEIPT_ITEM_USD_SQL}) IS NULL THEN 1 ELSE 0 END) AS lines_without_cost_usd,
         SUM(CASE WHEN COALESCE(sr.rate_to_usd, 0) > 0 AND COALESCE(sr.usd_to_somoni, 0) > 0 THEN 0
                  ELSE (${RECEIPT_ITEM_USD_SQL}) * sri.total_pieces END) AS amount_usd_old
       FROM stock_receipt_items sri JOIN stock_receipts sr ON sr.id = sri.receipt_id
       LEFT JOIN suppliers sup ON sup.id = sr.supplier_id
       WHERE 1=1${rw}`,
      rp
    );

    // Sales and returns of the period
    const [sw, sp] = where(per('created_at'), eq('store_id', storeId));
    const [salesRows] = await db.query(
      `SELECT payment_status, customer_id IS NOT NULL AS is_customer, COUNT(*) AS cnt, SUM(total_amount) AS amount
       FROM sales WHERE 1=1${sw} GROUP BY payment_status, is_customer`,
      sp
    );
    const [retRows] = await db.query(
      `SELECT customer_id IS NOT NULL AS is_customer, COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS amount
       FROM returns WHERE 1=1${sw} GROUP BY is_customer`,
      sp
    );
    const ret = {
      cnt: retRows.reduce((s, r) => s + num(r.cnt), 0),
      amount: retRows.reduce((s, r) => s + num(r.amount), 0),
    };
    // Sales to registered customers vs retail (no customer), each minus its own returns
    const channel = (isCustomer) => {
      const sl = salesRows.filter((r) => Boolean(Number(r.is_customer)) === isCustomer);
      const rt = retRows.filter((r) => Boolean(Number(r.is_customer)) === isCustomer);
      const amount = sl.reduce((s, r) => s + num(r.amount), 0);
      const returns = rt.reduce((s, r) => s + num(r.amount), 0);
      return {
        count: sl.reduce((s, r) => s + num(r.cnt), 0),
        amount: round2(amount),
        returns_count: rt.reduce((s, r) => s + num(r.cnt), 0),
        returns_amount: round2(returns),
        net: round2(amount - returns),
      };
    };
    const paidRows = salesRows.filter((r) => r.payment_status === 'PAID');
    const paid = {
      cnt: paidRows.reduce((s, r) => s + num(r.cnt), 0),
      amount: paidRows.reduce((s, r) => s + num(r.amount), 0),
    };
    const debtRows = salesRows.filter((r) => r.payment_status !== 'PAID');
    const salesCount = salesRows.reduce((s, r) => s + num(r.cnt), 0);
    const salesAmount = salesRows.reduce((s, r) => s + num(r.amount), 0);

    // Payments of the period: to us from customers and retail debtors; from us to suppliers and drivers
    const [cw, cp] = where(per('date'), eq('store_id', storeId));
    const [[custPay]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(sum), 0) AS amount FROM customer_operations WHERE type = 'PAYMENT'${cw}`,
      cp
    );
    const [ow, op] = where(per('ro.created_at'), eq('rd.store_id', storeId));
    const [[retailPay]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(ro.amount), 0) AS amount
       FROM retail_operations ro JOIN retail_debtors rd ON rd.id = ro.retail_debtor_id
       WHERE ro.type = 'PAYMENT'${ow}`,
      op
    );
    const [uw, up] = where(per('so.date'));
    const [supplierPay] = await db.query(
      `SELECT COALESCE(s.currency, 'unknown') AS currency, COUNT(*) AS cnt, SUM(so.sum) AS amount
       FROM supplier_operations so JOIN suppliers s ON s.id = so.supplier_id
       WHERE so.type = 'PAYMENT'${uw}
       GROUP BY currency ORDER BY currency`,
      up
    );
    const [dw, dp] = where(per('date'));
    const [[driverPay]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(sum), 0) AS amount FROM delivery_operations WHERE type = 'PAYMENT'${dw}`,
      dp
    );

    // Debts owed to us right now (only positive balances)
    const [kw, kp] = where(eq('store_id', storeId));
    const [[custDebt]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(-balance), 0) AS amount FROM customers WHERE balance < 0 AND status = 1${kw}`,
      kp
    );
    const [tw, tp] = where(eq('rd.store_id', storeId));
    const [[retailDebt]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(bal), 0) AS amount FROM (${RETAIL_DEBTOR_BALANCES_SQL(tw)}) x WHERE bal > 0`,
      tp
    );

    // What we owe suppliers (per currency) and delivery drivers, right now
    const [supplierBal] = await db.query(
      `SELECT COALESCE(s.currency, 'unknown') AS currency,
         SUM(CASE WHEN so.type = 'RECEIPT' THEN so.sum ELSE 0 END) AS received,
         SUM(CASE WHEN so.type = 'PAYMENT' THEN so.sum ELSE 0 END) AS paid
       FROM supplier_operations so JOIN suppliers s ON s.id = so.supplier_id
       GROUP BY currency ORDER BY currency`
    );
    const [[driverBal]] = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) AS accrued,
         COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN sum ELSE 0 END), 0) AS paid
       FROM delivery_operations`
    );

    // Profit of the period and stock value: per product, with the same unit cost as product statistics
    // Stock value still uses the average cost over all receipts; profit uses PROFIT RULES
    const [unitCost, rules] = await Promise.all([getUnitCostMap(), getProfitRules()]);
    const profit = await getPeriodProfit(p, storeId, rules);

    const [ww, wp] = where(eq('warehouse_id', storeId ? warehouseId : null));
    const [stockRows] = await db.query(
      `SELECT product_id, SUM(total_pieces) AS pieces FROM warehouse_stock WHERE 1=1${ww} GROUP BY product_id HAVING pieces > 0`,
      wp
    );
    const stock = { value: 0, pieces: 0, products: stockRows.length, products_without_cost: 0 };
    for (const r of stockRows) {
      const pieces = num(r.pieces);
      stock.pieces += pieces;
      const c = unitCost.get(r.product_id);
      if (c === undefined) stock.products_without_cost += 1;
      else stock.value += pieces * c;
    }

    // Expenses of the period (somoni), by store when one is selected
    const [ew, ep] = where(per('expense_date'), eq('store_id', storeId));
    const [[exp]] = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS amount FROM expenses WHERE status = 1${ew}`,
      ep
    );

    const debtAmount = debtRows.reduce((s, r) => s + num(r.amount), 0);
    res.json({
      year: p ? p.year : null,
      month: p ? p.month : null,
      store_id: storeId,
      receipts: {
        count: num(rcp.cnt),
        amount: round2(num(rcp.amount)),
        lines_without_cost: num(rcp.lines_without_cost),
        amount_usd: round2(num(rcp.amount_usd)),
        lines_without_cost_usd: num(rcp.lines_without_cost_usd),
        // Part of amount_usd from old receipts converted at the fixed rates above
        amount_usd_old: round2(num(rcp.amount_usd_old)),
        rates_old: { yuan_per_usd: OLD_YUAN_PER_USD, somoni_per_usd: OLD_SOMONI_PER_USD },
      },
      sales: {
        count: salesCount,
        amount: round2(salesAmount),
        paid_count: num(paid.cnt),
        paid_amount: round2(num(paid.amount)),
        debt_count: debtRows.reduce((s, r) => s + num(r.cnt), 0),
        debt_amount: round2(debtAmount),
        returns_count: num(ret.cnt),
        returns_amount: round2(num(ret.amount)),
        net: round2(salesAmount - num(ret.amount)),
        customers: channel(true),
        retail: channel(false),
      },
      payments: {
        from_customers: {
          count: num(custPay.cnt) + num(retailPay.cnt),
          amount: round2(num(custPay.amount) + num(retailPay.amount)),
        },
        to_suppliers: supplierPay.map((r) => ({ currency: r.currency, count: num(r.cnt), amount: round2(num(r.amount)) })),
        to_drivers: { count: num(driverPay.cnt), amount: round2(num(driverPay.amount)) },
      },
      debts: {
        customers: { count: num(custDebt.cnt), amount: round2(num(custDebt.amount)) },
        retail: { count: num(retailDebt.cnt), amount: round2(num(retailDebt.amount)) },
        total: round2(num(custDebt.amount) + num(retailDebt.amount)),
      },
      suppliers: supplierBal.map((r) => ({
        currency: r.currency,
        received: round2(num(r.received)),
        paid: round2(num(r.paid)),
        remaining: round2(num(r.received) - num(r.paid)),
      })),
      drivers: {
        accrued: round2(num(driverBal.accrued)),
        paid: round2(num(driverBal.paid)),
        remaining: round2(num(driverBal.accrued) - num(driverBal.paid)),
      },
      profit: {
        revenue: round2(profit.revenue),
        cost: round2(profit.cost),
        profit: round2(profit.profit),
        percent: profit.cost > 0 ? round2((profit.profit / profit.cost) * 100) : null,
        products_without_cost: profit.products_without_cost,
      },
      expenses: {
        count: num(exp.cnt),
        amount: round2(num(exp.amount)),
        net_profit: round2(profit.profit - num(exp.amount)),
      },
      stock: {
        value: round2(stock.value),
        pieces: Math.round(stock.pieces * 1000) / 1000,
        products: stock.products,
        products_without_cost: stock.products_without_cost,
      },
    });
  } catch (error) {
    console.error('Get statistics overview error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/sales/:id
app.get('/api/sales/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Get sale header
    const [saleRows] = await db.execute(
      `SELECT s.id, s.customer_id, c.full_name as customer_name, c.balance as customer_balance, s.total_amount, s.payment_status, s.created_by, 
              u.login as created_by_name, s.created_at, s.store_id, s.warehouse_id, st.name as store_name, w.name as warehouse_name
       FROM sales s
       LEFT JOIN customers c ON s.customer_id = c.id
       LEFT JOIN stores st ON s.store_id = st.id
       LEFT JOIN warehouses w ON s.warehouse_id = w.id
       JOIN users u ON s.created_by = u.id
       WHERE s.id = ?`,
      [id]
    );

    if (saleRows.length === 0) {
      return res.status(404).json({ error: 'Sale not found' });
    }

    // Get sale items
    const [itemRows] = await db.execute(
      'SELECT si.id, si.product_id, p.name as product_name, p.manufacturer, p.image, p.product_code, si.quantity, '
      + 'si.unit_price, si.total_price '
      + 'FROM sale_items si '
      + 'JOIN products p ON si.product_id = p.id '
      + 'WHERE si.sale_id = ?',
      [id]
    );

    res.json({
      ...saleRows[0],
      items: itemRows
    });
  } catch (error) {
    console.error('Get sale error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Returns Management Routes

// POST /api/returns/client - Возврат для зарегистрированных клиентов
app.post('/api/returns/client', authMiddleware, async (req, res) => {
  try {
    const { customer_id, store_id, items } = req.body;

    // Validate required fields
    if (!customer_id) {
      return res.status(400).json({ error: 'customer_id is required for client returns' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'store_id is required for client returns' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    // Validate each item
    for (const item of items) {
      if (!item.product_id || !(toQty(item.quantity) > 0) || !item.unit_price) {
        return res.status(400).json({ error: 'Each item must have product_id, quantity, and unit_price' });
      }
    }

    const customerId = customer_id;

    // Validate that customer exists
    const [customer] = await db.execute('SELECT id FROM customers WHERE id = ? AND status = 1', [customerId]);
    if (customer.length === 0) {
      return res.status(400).json({ error: 'Customer not found' });
    }

    // Validate that store exists and get warehouse
    const [store] = await db.execute(
      'SELECT warehouse_id FROM stores WHERE id = ? AND is_active = 1',
      [store_id]
    );

    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found or inactive' });
    }

    const returnWarehouseId = store[0].warehouse_id;

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Calculate total amount
      const total_amount = items.reduce((sum, item) => sum + (parseFloat(item.unit_price) * toQty(item.quantity)), 0);

      // Create return
      const [returnResult] = await connection.execute(
        'INSERT INTO returns (customer_id, total_amount, created_by, warehouse_id, store_id) VALUES (?, ?, ?, ?, ?)',
        [customerId, total_amount, req.user.id, returnWarehouseId, store_id || null]
      );
      const returnId = returnResult.insertId;

      // Process each item in the return
      for (const item of items) {
        const totalPrice = parseFloat(item.unit_price) * toQty(item.quantity);

        // Insert return item
        await connection.execute(
          'INSERT INTO return_items (return_id, product_id, quantity, unit_price, total_price) VALUES (?, ?, ?, ?, ?)',
          [returnId, item.product_id, toQty(item.quantity), item.unit_price, totalPrice]
        );

        // Update warehouse stock (add back the returned items) to the determined warehouse
        const [stockRows] = await connection.execute(
          'SELECT id, total_pieces FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [returnWarehouseId, item.product_id]
        );

        const addQty = toQty(item.quantity);

        if (stockRows.length > 0) {
          const currentStock = stockRows[0];
          const oldTotalPieces = currentStock.total_pieces;
          const newTotalPieces = roundQty(oldTotalPieces + addQty);

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ?, updated_at = NOW() WHERE id = ?',
            [newTotalPieces, currentStock.id]
          );

          // Record the IN change for return
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              oldTotalPieces, newTotalPieces,
              `Return #${returnId}`
            ]
          );
        } else {
          await connection.execute(
            'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces, weight_kg, volume_cbm) VALUES (?, ?, ?, 0, 0)',
            [returnWarehouseId, item.product_id, addQty]
          );

          // Record the IN change for return (new item)
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              0, addQty,
              `Return #${returnId}`
            ]
          );
        }
      }

      // Update customer balance (refund the returned amount)
      await connection.execute(
        'UPDATE customers SET balance = balance + ? WHERE id = ?',
        [total_amount, customerId]
      );

      // Commit transaction
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: returnId,
        message: 'Client return created successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Create client return error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/returns/retail-cash - Возврат для розничных клиентов (наличные)
app.post('/api/returns/retail-cash', authMiddleware, async (req, res) => {
  try {
    const { store_id, items } = req.body;

    // Validate required fields
    if (!store_id) {
      return res.status(400).json({ error: 'store_id is required for retail cash returns' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    // Validate each item
    for (const item of items) {
      if (!item.product_id || !(toQty(item.quantity) > 0) || !item.unit_price) {
        return res.status(400).json({ error: 'Each item must have product_id, quantity, and unit_price' });
      }
    }

    // Validate that store exists
    const [store] = await db.execute(
      'SELECT id, warehouse_id FROM stores WHERE id = ? AND is_active = 1',
      [store_id]
    );

    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found or inactive' });
    }

    const returnWarehouseId = store[0].warehouse_id;

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Calculate total amount
      const total_amount = items.reduce((sum, item) => sum + (parseFloat(item.unit_price) * toQty(item.quantity)), 0);

      // Create return (without customer_id for retail cash)
      const [returnResult] = await connection.execute(
        'INSERT INTO returns (total_amount, created_by, warehouse_id, store_id) VALUES (?, ?, ?, ?)',
        [total_amount, req.user.id, returnWarehouseId, store_id]
      );
      const returnId = returnResult.insertId;

      // Process each item in the return
      for (const item of items) {
        const totalPrice = parseFloat(item.unit_price) * toQty(item.quantity);

        // Insert return item
        await connection.execute(
          'INSERT INTO return_items (return_id, product_id, quantity, unit_price, total_price) VALUES (?, ?, ?, ?, ?)',
          [returnId, item.product_id, toQty(item.quantity), item.unit_price, totalPrice]
        );

        // Update warehouse stock (add back the returned items)
        const [stockRows] = await connection.execute(
          'SELECT id, total_pieces FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [returnWarehouseId, item.product_id]
        );

        const addQty = toQty(item.quantity);

        if (stockRows.length > 0) {
          const currentStock = stockRows[0];
          const oldTotalPieces = currentStock.total_pieces;
          const newTotalPieces = roundQty(oldTotalPieces + addQty);

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ?, updated_at = NOW() WHERE id = ?',
            [newTotalPieces, currentStock.id]
          );

          // Record the IN change for return
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              oldTotalPieces, newTotalPieces,
              `Retail cash return #${returnId}`
            ]
          );
        } else {
          await connection.execute(
            'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces, weight_kg, volume_cbm) VALUES (?, ?, ?, 0, 0)',
            [returnWarehouseId, item.product_id, addQty]
          );

          // Record the IN change for return (new item)
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              0, addQty,
              `Retail cash return #${returnId}`
            ]
          );
        }
      }

      // Commit transaction
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: returnId,
        message: 'Retail cash return created successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Create retail cash return error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/returns/retail-debt - Возврат для розничных клиентов (в долг)
app.post('/api/returns/retail-debt', authMiddleware, async (req, res) => {
  try {
    const { retail_debtor_id, store_id, items } = req.body;

    // Validate required fields
    if (!retail_debtor_id) {
      return res.status(400).json({ error: 'retail_debtor_id is required for retail debt returns' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'store_id is required for retail debt returns' });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required' });
    }

    // Validate each item
    for (const item of items) {
      if (!item.product_id || !(toQty(item.quantity) > 0) || !item.unit_price) {
        return res.status(400).json({ error: 'Each item must have product_id, quantity, and unit_price' });
      }
    }

    // Validate that retail debtor exists
    const [debtor] = await db.execute('SELECT id FROM retail_debtors WHERE id = ?', [retail_debtor_id]);
    if (debtor.length === 0) {
      return res.status(400).json({ error: 'Retail debtor not found' });
    }

    // Validate that store exists
    const [store] = await db.execute(
      'SELECT id, warehouse_id FROM stores WHERE id = ? AND is_active = 1',
      [store_id]
    );

    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found or inactive' });
    }

    const returnWarehouseId = store[0].warehouse_id;

    // Start transaction
    const connection = await db.getConnection();
    await connection.beginTransaction();

    try {
      // Calculate total amount
      const total_amount = items.reduce((sum, item) => sum + (parseFloat(item.unit_price) * toQty(item.quantity)), 0);

      // Create return (link to retail debtor)
      const [returnResult] = await connection.execute(
        'INSERT INTO returns (total_amount, created_by, retail_debtor_id, warehouse_id, store_id) VALUES (?, ?, ?, ?, ?)',
        [total_amount, req.user.id, retail_debtor_id, returnWarehouseId, store_id]
      );
      const returnId = returnResult.insertId;

      // Process each item in the return
      for (const item of items) {
        const totalPrice = parseFloat(item.unit_price) * toQty(item.quantity);

        // Insert return item
        await connection.execute(
          'INSERT INTO return_items (return_id, product_id, quantity, unit_price, total_price) VALUES (?, ?, ?, ?, ?)',
          [returnId, item.product_id, toQty(item.quantity), item.unit_price, totalPrice]
        );

        // Update warehouse stock (add back the returned items)
        const [stockRows] = await connection.execute(
          'SELECT id, total_pieces FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [returnWarehouseId, item.product_id]
        );

        const addQty = toQty(item.quantity);

        if (stockRows.length > 0) {
          const currentStock = stockRows[0];
          const oldTotalPieces = currentStock.total_pieces;
          const newTotalPieces = roundQty(oldTotalPieces + addQty);

          await connection.execute(
            'UPDATE warehouse_stock SET total_pieces = ?, updated_at = NOW() WHERE id = ?',
            [newTotalPieces, currentStock.id]
          );

          // Record the IN change for return
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              oldTotalPieces, newTotalPieces,
              `Retail debt return #${returnId} (debtor #${retail_debtor_id})`
            ]
          );
        } else {
          await connection.execute(
            'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces, weight_kg, volume_cbm) VALUES (?, ?, ?, 0, 0)',
            [returnWarehouseId, item.product_id, addQty]
          );

          // Record the IN change for return (new item)
          await connection.execute(
            `INSERT INTO stock_changes 
             (warehouse_id, product_id, user_id, change_type,
              old_total_pieces, new_total_pieces,
              old_weight_kg, new_weight_kg,
              old_volume_cbm, new_volume_cbm, reason)
             VALUES (?, ?, ?, 'IN', ?, ?, 0, 0, 0, 0, ?)`,
            [
              returnWarehouseId, item.product_id, req.user.id,
              0, addQty,
              `Retail debt return #${returnId} (debtor #${retail_debtor_id})`
            ]
          );
        }
      }

      // Create retail operation to reduce debtor's debt
      await connection.execute(
        'INSERT INTO retail_operations (retail_debtor_id, amount, type, description) VALUES (?, ?, ?, ?)',
        [retail_debtor_id, total_amount, 'RETURN', `Return #${returnId}`]
      );

      // Commit transaction
      await connection.commit();
      connection.release();

      res.status(201).json({
        id: returnId,
        retail_debtor_id: retail_debtor_id,
        message: 'Retail debt return created successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Create retail debt return error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/returns
app.get('/api/returns', authMiddleware, async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT r.id, r.customer_id, c.full_name as customer_name, r.retail_debtor_id, rd.customer_name as retail_debtor_name, r.total_amount, r.created_by, 
              u.login as created_by_name, r.created_at, r.sale_id, r.warehouse_id, r.store_id
       FROM returns r
       LEFT JOIN customers c ON r.customer_id = c.id
       LEFT JOIN retail_debtors rd ON r.retail_debtor_id = rd.id
       JOIN users u ON r.created_by = u.id
       ORDER BY r.created_at DESC`
    );

    res.json(rows);
  } catch (error) {
    console.error('Get returns error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/returns/:id
app.get('/api/returns/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Get return header
    const [returnRows] = await db.execute(
      `SELECT r.id, r.customer_id, c.full_name as customer_name, r.retail_debtor_id, rd.customer_name as retail_debtor_name, r.total_amount, r.created_by, 
              u.login as created_by_name, r.created_at, r.sale_id, r.warehouse_id, r.store_id
             FROM returns r
             LEFT JOIN customers c ON r.customer_id = c.id
             LEFT JOIN retail_debtors rd ON r.retail_debtor_id = rd.id
             JOIN users u ON r.created_by = u.id
             WHERE r.id = ?`,
      [id]
    );

    if (returnRows.length === 0) {
      return res.status(404).json({ error: 'Return not found' });
    }

    // Get return items
    const [itemRows] = await db.execute(
      'SELECT ri.id, ri.product_id, p.name as product_name, p.manufacturer, p.image, p.product_code, ri.quantity, '
      + 'ri.unit_price, ri.total_price '
      + 'FROM return_items ri '
      + 'JOIN products p ON ri.product_id = p.id '
      + 'WHERE ri.return_id = ?',
      [id]
    );

    res.json({
      ...returnRows[0],
      items: itemRows
    });
  } catch (error) {
    console.error('Get return error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Expenses Management Routes

// POST /api/expenses
app.post('/api/expenses', authMiddleware, async (req, res) => {
  try {
    const { amount, comment, expense_date, store_id } = req.body;

    // Validate required fields
    if (!amount) {
      return res.status(400).json({ error: 'Amount is required' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'Store ID is required' });
    }

    // Validate amount is a number
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }

    // Validate store_id exists
    const [storeResult] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
    if (storeResult.length === 0) {
      return res.status(400).json({ error: 'Store not found' });
    }

    // Validate date format if provided
    let expenseDate = new Date();
    if (expense_date) {
      expenseDate = new Date(expense_date);
      if (isNaN(expenseDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date format' });
      }
    }

    const [result] = await db.execute(
      'INSERT INTO expenses (amount, comment, expense_date, store_id) VALUES (?, ?, ?, ?)',
      [parsedAmount, comment || null, expenseDate.toISOString().split('T')[0], store_id]
    );

    res.status(201).json({
      id: result.insertId,
      amount: parsedAmount,
      comment: comment || null,
      expense_date: expenseDate.toISOString().split('T')[0],
      store_id: store_id,
      message: 'Expense added successfully'
    });
  } catch (error) {
    console.error('Add expense error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/expenses
app.get('/api/expenses', authMiddleware, async (req, res) => {
  try {
    const { month, year, store_id } = req.query;

    let query = 'SELECT e.id, e.amount, e.comment, e.expense_date, e.store_id, s.name as store_name, e.created_at, e.updated_at FROM expenses e LEFT JOIN stores s ON e.store_id = s.id';
    const params = [];
    let conditions = ['e.status = 1'];

    // Add date filtering if month and/or year are provided
    if (month && year) {
      // Both month and year provided
      const dateCondition = 'DATE_FORMAT(e.expense_date, "%Y-%m") = ?';
      conditions.push(dateCondition);
      params.push(`${year}-${String(month).padStart(2, '0')}`);
    } else if (year) {
      // Only year provided
      const dateCondition = 'YEAR(e.expense_date) = ?';
      conditions.push(dateCondition);
      params.push(parseInt(year, 10));
    } else if (month) {
      // Only month provided - this doesn't make sense without year, so we could ignore or use current year
      // For now, we'll ignore month without year to avoid ambiguous results
    }

    // Add store filtering if store_id is provided
    if (store_id) {
      conditions.push('e.store_id = ?');
      params.push(store_id);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY e.expense_date DESC, e.created_at DESC';

    const [rows] = await db.execute(query, params);

    res.json(rows);
  } catch (error) {
    console.error('Get expenses error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/expenses/:id
app.get('/api/expenses/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [rows] = await db.execute(
      'SELECT e.id, e.amount, e.comment, e.expense_date, e.store_id, s.name as store_name, e.created_at, e.updated_at FROM expenses e LEFT JOIN stores s ON e.store_id = s.id WHERE e.id = ? AND e.status = 1',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get expense error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/expenses/:id
app.put('/api/expenses/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, comment, expense_date, store_id } = req.body;

    // Validate required fields if provided
    if (amount !== undefined) {
      const parsedAmount = parseFloat(amount);
      if (isNaN(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: 'Amount must be a positive number' });
      }
    }

    if (store_id !== undefined) {
      // Validate store_id exists
      const [storeResult] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
      if (storeResult.length === 0) {
        return res.status(400).json({ error: 'Store not found' });
      }
    }

    // Validate date format if provided
    let expenseDate = null;
    if (expense_date) {
      expenseDate = new Date(expense_date);
      if (isNaN(expenseDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date format' });
      }
      expenseDate = expenseDate.toISOString().split('T')[0];
    }

    // Prepare update parameters
    let updateQuery = 'UPDATE expenses SET ';
    const queryParams = [];

    if (amount !== undefined) {
      updateQuery += 'amount = ?';
      queryParams.push(parseFloat(amount));
    }

    if (comment !== undefined) {
      if (queryParams.length > 0) updateQuery += ', ';
      updateQuery += 'comment = ?';
      queryParams.push(comment || null);
    }

    if (expense_date !== undefined) {
      if (queryParams.length > 0) updateQuery += ', ';
      updateQuery += 'expense_date = ?';
      queryParams.push(expenseDate);
    }

    if (store_id !== undefined) {
      if (queryParams.length > 0) updateQuery += ', ';
      updateQuery += 'store_id = ?';
      queryParams.push(store_id);
    }

    updateQuery += ', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 1';
    queryParams.push(id);

    const [result] = await db.execute(updateQuery, queryParams);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    const [updatedExpense] = await db.execute(
      'SELECT e.id, e.amount, e.comment, e.expense_date, e.store_id, s.name as store_name, e.created_at, e.updated_at FROM expenses e LEFT JOIN stores s ON e.store_id = s.id WHERE e.id = ?',
      [id]
    );

    res.json({
      ...updatedExpense[0],
      message: 'Expense updated successfully'
    });
  } catch (error) {
    console.error('Update expense error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/expenses/:id
app.delete('/api/expenses/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Soft delete: excluded from lists and from financial summaries
    const [result] = await db.execute('UPDATE expenses SET status = 0 WHERE id = ? AND status = 1', [id]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    res.json({
      message: 'Expense deleted successfully'
    });
  } catch (error) {
    console.error('Delete expense error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Store financial summary: same numbers as the income chart and the statistics overview ----

// [start, end) from ?month=&year= of the financial summary; null = all time.
// month without year → that month of the current year.
const summaryRange = (query) => {
  const monthRaw = parseInt(query.month, 10);
  const month = monthRaw >= 1 && monthRaw <= 12 ? monthRaw : null;
  const yearRaw = parseInt(query.year, 10);
  const year = yearRaw > 0 ? yearRaw : (month ? new Date().getFullYear() : null);
  if (!year) return null;
  const pad = (n) => String(n).padStart(2, '0');
  if (!month) return { start: `${year}-01-01`, end: `${year + 1}-01-01` };
  return {
    start: `${year}-${pad(month)}-01`,
    end: month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`,
  };
};

// Money received per store in the range (null = all time), keyed by store_id.
// cash − cash_returns + customer_payments + retail_payments is exactly the income chart total;
// reseller_payments (PAYMENT_FROM_RESELLER) come on top and are not in the chart.
const getStoresIncome = async (range) => {
  const per = (col) => (range ? [` AND ${col} >= ? AND ${col} < ?`, [range.start, range.end]] : ['', []]);
  const [sw, sp] = per('created_at');
  const [cw, cp] = per('date');
  const [ow, op] = per('ro.created_at');
  const [cash] = await db.query(
    `SELECT store_id, SUM(total_amount) AS amount FROM sales WHERE payment_status = 'PAID'${sw} GROUP BY store_id`, sp
  );
  const [cashReturns] = await db.query(
    `SELECT store_id, SUM(total_amount) AS amount FROM returns
     WHERE customer_id IS NULL AND retail_debtor_id IS NULL${sw} GROUP BY store_id`, sp
  );
  const [customerPay] = await db.query(
    `SELECT store_id, SUM(sum) AS amount FROM customer_operations WHERE type = 'PAYMENT'${cw} GROUP BY store_id`, cp
  );
  const [retailPay] = await db.query(
    `SELECT rd.store_id, SUM(ro.amount) AS amount
     FROM retail_operations ro JOIN retail_debtors rd ON rd.id = ro.retail_debtor_id
     WHERE ro.type = 'PAYMENT'${ow} GROUP BY rd.store_id`, op
  );
  const [resellerPay] = await db.query(
    `SELECT store_id, SUM(sum) AS amount FROM reseller_operations WHERE type = 'PAYMENT_FROM_RESELLER'${cw} GROUP BY store_id`, cp
  );
  const result = new Map();
  const get = (id) => {
    if (!result.has(id)) {
      result.set(id, { cash: 0, cash_returns: 0, customer_payments: 0, retail_payments: 0, reseller_payments: 0 });
    }
    return result.get(id);
  };
  const add = (rows, field) => rows.forEach((r) => { get(r.store_id)[field] += Number(r.amount) || 0; });
  add(cash, 'cash');
  add(cashReturns, 'cash_returns');
  add(customerPay, 'customer_payments');
  add(retailPay, 'retail_payments');
  add(resellerPay, 'reseller_payments');
  return result;
};

// Debts owed to us right now, keyed by store_id. Only positive balances count: an overpaid
// retail debtor does not reduce what the others owe (same as the statistics overview and the debtor list).
const getStoresDebts = async () => {
  const [customers] = await db.query(
    `SELECT store_id, SUM(-balance) AS amount FROM customers WHERE balance < 0 AND status = 1 GROUP BY store_id`
  );
  const [retail] = await db.query(
    `SELECT store_id, SUM(bal) AS amount FROM (${RETAIL_DEBTOR_BALANCES_SQL('')}) x WHERE bal > 0 GROUP BY store_id`
  );
  const result = new Map();
  const get = (id) => {
    if (!result.has(id)) result.set(id, { customers: 0, retail: 0 });
    return result.get(id);
  };
  customers.forEach((r) => { get(r.store_id).customers += Number(r.amount) || 0; });
  retail.forEach((r) => { get(r.store_id).retail += Number(r.amount) || 0; });
  return result;
};

// Expenses in the range, keyed by store_id
const getStoresExpenses = async (range) => {
  const [rows] = await db.query(
    `SELECT store_id, SUM(amount) AS amount FROM expenses
     WHERE status = 1${range ? ' AND expense_date >= ? AND expense_date < ?' : ''} GROUP BY store_id`,
    range ? [range.start, range.end] : []
  );
  return new Map(rows.map((r) => [r.store_id, Number(r.amount) || 0]));
};

// One store's summary in the response shape the frontend already uses.
// total_sales keeps its name for compatibility but is the money received (income).
const storeSummary = (store, income, debts, expenses, profit) => {
  const i = income || { cash: 0, cash_returns: 0, customer_payments: 0, retail_payments: 0, reseller_payments: 0 };
  const d = debts || { customers: 0, retail: 0 };
  const p = profit || { revenue: 0, cost: 0, profit: 0, products_without_cost: 0 };
  const total = i.cash - i.cash_returns + i.customer_payments + i.retail_payments + i.reseller_payments;
  const exp = expenses || 0;
  return {
    store_id: Number(store.id),
    store_name: store.name,
    total_sales: round2(total),
    total_debts: round2(d.customers + d.retail),
    total_expenses: round2(exp),
    profit: round2(p.profit),
    net_profit: round2(p.profit - exp),
    products_without_cost: p.products_without_cost,
    breakdown: {
      cash_sales: round2(i.cash),
      cash_returns: round2(i.cash_returns),
      paid_debts: round2(i.customer_payments),
      retail_debt_payments: round2(i.retail_payments),
      reseller_sales: round2(i.reseller_payments),
      customer_debt_balance: round2(d.customers),
      retail_debt_balance: round2(d.retail),
    },
  };
};

// GET /api/stores/:id/financial-summary?month=&year=
// total_sales — money received (income chart total + payments from resellers),
// total_debts — owed to us right now, total_expenses, profit — as in the statistics overview,
// net_profit = profit − expenses.
app.get('/api/stores/:id/financial-summary', authMiddleware, async (req, res) => {
  try {
    const storeId = Number(req.params.id);
    if (!Number.isInteger(storeId)) {
      return res.status(400).json({ error: 'Invalid store id' });
    }
    const [storeResult] = await db.execute('SELECT id, name FROM stores WHERE id = ?', [storeId]);
    if (storeResult.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }
    const range = summaryRange(req.query);
    const [income, debts, expenses, rules] = await Promise.all([
      getStoresIncome(range), getStoresDebts(), getStoresExpenses(range), getProfitRules(),
    ]);
    const profit = await getPeriodProfit(range, storeId, rules);
    res.json(storeSummary(storeResult[0], income.get(storeId), debts.get(storeId), expenses.get(storeId), profit));
  } catch (error) {
    console.error('Get store financial summary error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stores/:id/income-chart?month=&year=
// Money actually received by the store, for the sales chart:
//   cash — sales paid at once (payment_status = 'PAID', any customer) minus retail cash returns
//   debt_payments — payments of debts for goods: registered customers (customer_operations PAYMENT)
//                   and retail debtors (retail_operations PAYMENT)
// Reseller operations are not included. With month → one bucket per day, otherwise per month of the year.
app.get('/api/stores/:id/income-chart', authMiddleware, async (req, res) => {
  try {
    const storeId = Number(req.params.id);
    if (!Number.isInteger(storeId)) {
      return res.status(400).json({ error: 'Invalid store id' });
    }
    if (req.user.role !== 'ADMIN' && Number(req.user.store_id) !== storeId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const period = chartPeriod(req.query);
    const items = await getIncomeChartItems(period, storeId);

    res.json({
      store_id: storeId,
      year: period.year,
      month: period.month,
      granularity: period.granularity,
      totals: {
        cash: round2(items.reduce((s, i) => s + i.cash, 0)),
        debt_payments: round2(items.reduce((s, i) => s + i.debt_payments, 0)),
        total: round2(items.reduce((s, i) => s + i.total, 0)),
      },
      items,
    });
  } catch (error) {
    console.error('Get store income chart error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stores/financial-summary?month=&year=
// The same summary as GET /api/stores/:id/financial-summary, for every store.
app.get('/api/stores/financial-summary', authMiddleware, async (req, res) => {
  try {
    const range = summaryRange(req.query);
    const [[stores], income, debts, expenses, rules] = await Promise.all([
      db.execute('SELECT id, name FROM stores ORDER BY name'),
      getStoresIncome(range), getStoresDebts(), getStoresExpenses(range), getProfitRules(),
    ]);
    const storeStats = [];
    for (const store of stores) {
      const profit = await getPeriodProfit(range, store.id, rules);
      storeStats.push(storeSummary(store, income.get(store.id), debts.get(store.id), expenses.get(store.id), profit));
    }
    res.json({
      stores: storeStats,
      total_stores: stores.length,
    });
  } catch (error) {
    console.error('Get all stores financial summary error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Reseller Management Routes

// POST /api/resellers
app.post('/api/resellers', authMiddleware, async (req, res) => {
  try {
    const { name, phone, balance, status, store_id } = req.body;

    // Validate required fields
    if (!name) {
      return res.status(400).json({ error: 'Reseller name is required' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'Store ID is required' });
    }

    // Validate that store exists
    const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found' });
    }

    const [result] = await db.execute(
      'INSERT INTO resellers (name, phone, balance, status, store_id) VALUES (?, ?, ?, ?, ?)',
      [name, phone || null, balance || 0, status !== undefined ? status : 1, store_id]
    );

    res.status(201).json({
      id: result.insertId,
      name,
      phone,
      balance: balance || 0,
      status: status !== undefined ? status : 1,
      store_id,
      message: 'Reseller created successfully'
    });
  } catch (error) {
    console.error('Add reseller error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/resellers/statistics - Get statistics for all resellers
app.get('/api/resellers/statistics', authMiddleware, authorizeStoreAccess(true), async (req, res) => {
  try {
    // Determine store_id for filtering
    const storeId = req.user.role === 'ADMIN' && req.query.store_id 
      ? parseInt(req.query.store_id) 
      : req.userStoreId;

    // Build WHERE condition for store filtering
    const storeCondition = storeId ? `AND store_id = ${storeId}` : '';
    
    // Get total receipts from reseller_operations (на сколько я взял у реселлера)
    const [totalReceiptsResult] = await db.execute(
      `SELECT COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) as total_receipts
       FROM reseller_operations WHERE 1=1 ${storeCondition}`
    );

    // Get total sales from reseller_operations (на сколько я продал реселлеру)
    const [totalSalesResult] = await db.execute(
      `SELECT COALESCE(SUM(CASE WHEN type = 'SALE' THEN sum ELSE 0 END), 0) as total_sales
       FROM reseller_operations WHERE 1=1 ${storeCondition}`
    );

    // Get total payments made by me to resellers (сколько я ему заплатил)
    const [myPaymentsResult] = await db.execute(
      `SELECT COALESCE(SUM(CASE WHEN type = 'PAYMENT_TO_RESELLER' THEN sum ELSE 0 END), 0) as my_payments
       FROM reseller_operations WHERE 1=1 ${storeCondition}`
    );

    // Get total payments made by resellers to me (сколько он мне заплатил)
    const [resellerPaymentsResult] = await db.execute(
      `SELECT COALESCE(SUM(CASE WHEN type = 'PAYMENT_FROM_RESELLER' THEN sum ELSE 0 END), 0) as reseller_payments
       FROM reseller_operations WHERE 1=1 ${storeCondition}`
    );

    // Get total debt balance (сумма всех текущих балансов реселлеров)
    const [totalDebtResult] = await db.execute(
      `SELECT COALESCE(SUM(balance), 0) as total_debt_balance
       FROM resellers WHERE status = 1 ${storeId ? `AND store_id = ${storeId}` : ''}`
    );

    // Get count of active resellers
    const [resellerCountResult] = await db.execute(
      `SELECT COUNT(*) as active_resellers
       FROM resellers WHERE status = 1 ${storeId ? `AND store_id = ${storeId}` : ''}`
    );

    const totalReceipts = parseFloat(totalReceiptsResult[0].total_receipts);
    const totalSales = parseFloat(totalSalesResult[0].total_sales);
    const myPayments = parseFloat(myPaymentsResult[0].my_payments);
    const resellerPayments = parseFloat(resellerPaymentsResult[0].reseller_payments);
    const totalDebtBalance = parseFloat(totalDebtResult[0].total_debt_balance);
    const activeResellers = parseInt(resellerCountResult[0].active_resellers);

    res.json({
      summary: {
        total_receipts: parseFloat(totalReceipts.toFixed(2)),
        total_sales: parseFloat(totalSales.toFixed(2)),
        my_payments: parseFloat(myPayments.toFixed(2)),
        reseller_payments: parseFloat(resellerPayments.toFixed(2)),
        total_debt_balance: parseFloat(totalDebtBalance.toFixed(2)),
        active_resellers: activeResellers
      },
      breakdown: {
        receipts_from_operations: parseFloat(totalReceipts.toFixed(2)),
        sales_from_operations: parseFloat(totalSales.toFixed(2)),
        payments_made_to_resellers: parseFloat(myPayments.toFixed(2)),
        payments_received_from_resellers: parseFloat(resellerPayments.toFixed(2)),
        outstanding_debt_balance: parseFloat(totalDebtBalance.toFixed(2))
      }
    });
  } catch (error) {
    console.error('Get resellers statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/resellers/:id
app.get('/api/resellers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    const [rows] = await db.execute(
      'SELECT id, name, phone, balance, status, store_id, created_at, updated_at FROM resellers WHERE id = ?',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    res.json(rows[0]);
  } catch (error) {
    console.error('Get reseller error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/resellers/:id
app.put('/api/resellers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, balance, status, store_id } = req.body;

    // Validate required fields
    if (!name) {
      return res.status(400).json({ error: 'Reseller name is required' });
    }

    if (!store_id) {
      return res.status(400).json({ error: 'Store ID is required' });
    }

    // Validate that store exists
    const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
    if (store.length === 0) {
      return res.status(400).json({ error: 'Store not found' });
    }

    // Check if reseller exists
    const [existingReseller] = await db.execute('SELECT id FROM resellers WHERE id = ?', [id]);

    if (existingReseller.length === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    const [result] = await db.execute(
      'UPDATE resellers SET name = ?, phone = ?, balance = ?, status = ?, store_id = ? WHERE id = ?',
      [name, phone || null, balance !== undefined ? balance : 0, status !== undefined ? status : 1, store_id, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    const [updatedReseller] = await db.execute(
      'SELECT id, name, phone, balance, status, store_id, created_at, updated_at FROM resellers WHERE id = ?',
      [id]
    );

    res.json({
      ...updatedReseller[0],
      message: 'Reseller updated successfully'
    });
  } catch (error) {
    console.error('Update reseller error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/resellers/:id/payment
app.post('/api/resellers/:id/payment', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, store_id, note, payment_type } = req.body;

    // Validate required fields
    if (!amount) {
      return res.status(400).json({ error: 'Amount is required' });
    }

    if (!payment_type || !['PAYMENT_TO_RESELLER', 'PAYMENT_FROM_RESELLER'].includes(payment_type)) {
      return res.status(400).json({ error: 'payment_type must be PAYMENT_TO_RESELLER or PAYMENT_FROM_RESELLER' });
    }

    // Check if reseller exists
    const [existingReseller] = await db.execute('SELECT id, balance FROM resellers WHERE id = ? AND status = 1', [id]);

    if (existingReseller.length === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    // Validate store if provided and get warehouse_id\r\n    let storeId = null;\r\n    let warehouseId = null;
    if (store_id) {
      const [store] = await db.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
      if (store.length === 0) {
        return res.status(400).json({ error: 'Store not found' });
      }
      storeId = store_id;
      warehouseId = store[0].warehouse_id;
    }

    // Update reseller balance based on payment direction
    let newBalance;
    if (payment_type === 'PAYMENT_TO_RESELLER') {
      // You pay reseller - decrease your debt (reseller's balance decreases)
      newBalance = parseFloat(existingReseller[0].balance) - parseFloat(amount);
    } else {
      // Reseller pays you - decrease reseller's debt (reseller's balance increases)
      newBalance = parseFloat(existingReseller[0].balance) + parseFloat(amount);
    }
    
    await db.execute('UPDATE resellers SET balance = ? WHERE id = ?', [newBalance, id]);

    // Record the payment operation
    const [result] = await db.execute(
      'INSERT INTO reseller_operations (reseller_id, store_id, sum, type, note) VALUES (?, ?, ?, ?, ?)',
      [id, storeId, amount, payment_type, note || null]
    );

    res.json({
      operation_id: result.insertId,
      reseller_id: id,
      amount: amount,
      payment_type: payment_type,
      new_balance: newBalance,
      message: 'Payment recorded successfully'
    });
  } catch (error) {
    console.error('Record reseller payment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/resellers/:id/operations - Create operation (RECEIPT, SALE, RETURN) with items
app.post('/api/resellers/:id/operations', authMiddleware, async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { id } = req.params;
    const { type, amount, store_id, note, items } = req.body;

    // Validate required fields
    if (!type || !['RECEIPT', 'SALE', 'RETURN'].includes(type)) {
      connection.release();
      return res.status(400).json({ error: 'Type must be RECEIPT, SALE, or RETURN' });
    }

    // Check if reseller exists
    const [existingReseller] = await connection.execute('SELECT id, balance FROM resellers WHERE id = ? AND status = 1', [id]);

    if (existingReseller.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Reseller not found' });
    }

    // Validate store if provided and get warehouse_id
    let storeId = null;
    let warehouseId = null;
    if (store_id) {
      const [store] = await connection.execute('SELECT id, warehouse_id FROM stores WHERE id = ?', [store_id]);
      if (store.length === 0) {
        connection.release();
        return res.status(400).json({ error: 'Store not found' });
      }
      storeId = store_id;
      warehouseId = store[0].warehouse_id;
    }

    // Calculate total amount from items (required)
    let totalAmount = 0;
    if (!items || !Array.isArray(items) || items.length === 0) {
      connection.release();
      return res.status(400).json({ error: 'Items array is required' });
    }
    
    totalAmount = items.reduce((sum, item) => {
      const qty = parseFloat(item.quantity) || 0;
      const price = parseFloat(item.price) || 0;
      return sum + (qty * price);
    }, 0);

    // Pre-check stock availability for SALE operations before transaction
    if (type === 'SALE') {
      for (const item of items) {
        const productId = item.product_id;
        const quantity = parseFloat(item.quantity) || 0;

        const [stockCheck] = await connection.execute(
          'SELECT total_pieces FROM warehouse_stock WHERE warehouse_id = ? AND product_id = ?',
          [warehouseId, productId]
        );

        if (stockCheck.length === 0 || stockCheck[0].total_pieces < quantity) {
          const availableStock = stockCheck.length > 0 ? stockCheck[0].total_pieces : 0;
          connection.release();
          return res.status(400).json({
            error: `Not enough stock for product ID: ${productId}. Requested: ${quantity}, Available: ${availableStock}`
          });
        }
      }
    }

    // Start transaction
    await connection.beginTransaction();

    try {
      // Update reseller balance based on operation type
      let newBalance;
      if (type === 'RECEIPT') {
        // You receive goods from reseller - you owe them (balance increases)
        newBalance = parseFloat(existingReseller[0].balance) + totalAmount;
      } else if (type === 'SALE') {
        // You sell goods to reseller - they owe you (balance decreases)
        newBalance = parseFloat(existingReseller[0].balance) - totalAmount;
      } else if (type === 'RETURN') {
        // Return - decreases balance (either direction depending on context)
        newBalance = parseFloat(existingReseller[0].balance) - totalAmount;
      }

      await connection.execute('UPDATE resellers SET balance = ? WHERE id = ?', [newBalance, id]);

      // Record the operation
      const [result] = await connection.execute(
        'INSERT INTO reseller_operations (reseller_id, store_id, sum, type, note) VALUES (?, ?, ?, ?, ?)',
        [id, storeId, totalAmount, type, note || null]
      );

      const operationId = result.insertId;

      // If items provided, update stock and record items
      if (items && Array.isArray(items) && items.length > 0) {
        for (const item of items) {
          const productId = item.product_id;
          const quantity = parseFloat(item.quantity) || 0;
          const price = parseFloat(item.price) || 0;
          const total = quantity * price;

          // Validate product exists
          const [product] = await connection.execute('SELECT id, name FROM products WHERE id = ?', [productId]);
          if (product.length === 0) {
            continue; // Skip invalid products
          }

          // Save item to reseller_operation_items
          await connection.execute(
            'INSERT INTO reseller_operation_items (operation_id, product_id, quantity, price, total) VALUES (?, ?, ?, ?, ?)',
            [operationId, productId, quantity, price, total]
          );

          if (type === 'RECEIPT') {
            // Add stock when receiving from reseller
            await connection.execute(
              'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE total_pieces = total_pieces + ?',
              [warehouseId, productId, quantity, quantity]
            );
          } else if (type === 'SALE') {
            // Remove stock when selling to reseller
            await connection.execute(
              'UPDATE warehouse_stock SET total_pieces = total_pieces - ? WHERE product_id = ? AND warehouse_id = ?',
              [quantity, productId, warehouseId]
            );
          } else if (type === 'RETURN') {
            // Add stock back on return
            await connection.execute(
              'INSERT INTO warehouse_stock (warehouse_id, product_id, total_pieces) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE total_pieces = total_pieces + ?',
              [warehouseId, productId, quantity, quantity]
            );
          }
        }
      }

      // Commit transaction
      await connection.commit();
      connection.release();

      res.json({
        operation_id: operationId,
        reseller_id: id,
        type: type,
        amount: totalAmount,
        items_count: items ? items.length : 0,
        new_balance: newBalance,
        message: 'Operation recorded successfully'
      });
    } catch (error) {
      await connection.rollback();
      connection.release();
      throw error;
    }
  } catch (error) {
    console.error('Record reseller operation error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/resellers/:id/operations - Get operation history
app.get('/api/resellers/:id/operations', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { type, store_id, limit = 50 } = req.query;

    // Check if reseller exists
    const idValue = parseInt(id, 10);
    if (isNaN(idValue)) {
      return res.status(400).json({ error: 'Invalid reseller ID' });
    }
    
    const [existingReseller] = await db.execute('SELECT id, name, balance FROM resellers WHERE id = ?', [idValue]);

    if (existingReseller.length === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    // Build query with optional filters
    let query = `SELECT ro.id, ro.reseller_id, ro.store_id, ro.sum, ro.type, ro.note, ro.date, s.name as store_name FROM reseller_operations ro LEFT JOIN stores s ON ro.store_id = s.id WHERE ro.reseller_id = ?`;
    let params = [idValue];

    if (type) {
      const validTypes = ['RECEIPT', 'SALE', 'PAYMENT_TO_RESELLER', 'PAYMENT_FROM_RESELLER', 'RETURN'];
      if (!validTypes.includes(type)) {
        return res.status(400).json({ error: 'Invalid type parameter' });
      }
      query += ' AND ro.type = ?';
      params.push(type);
    }

    if (store_id) {
      const storeIdValue = parseInt(store_id, 10);
      if (!isNaN(storeIdValue)) {
        query += ' AND ro.store_id = ?';
        params.push(storeIdValue);
      }
    }

    query += ' ORDER BY ro.date DESC LIMIT ' + (isNaN(parseInt(limit, 10)) ? 50 : parseInt(limit, 10));

    const [operations] = await db.execute(query, params);

    // Get items for each operation
    const operationsWithItems = await Promise.all(
      operations.map(async (operation) => {
        const [items] = await db.execute(
          `SELECT roi.id, roi.product_id, p.name as product_name, p.manufacturer, p.image, 
                  roi.quantity, roi.price, roi.total
           FROM reseller_operation_items roi
           JOIN products p ON roi.product_id = p.id
           WHERE roi.operation_id = ?`,
          [operation.id]
        );
        return { ...operation, items };
      })
    );

    res.json({
      reseller: existingReseller[0],
      operations: operationsWithItems
    });
  } catch (error) {
    console.error('Get reseller operations error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/resellers/:id (soft delete)
app.delete('/api/resellers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if reseller exists
    const [existingReseller] = await db.execute('SELECT id FROM resellers WHERE id = ?', [id]);

    if (existingReseller.length === 0) {
      return res.status(404).json({ error: 'Reseller not found' });
    }

    // Soft delete by setting status to 0
    await db.execute('UPDATE resellers SET status = 0 WHERE id = ?', [id]);

    res.json({
      message: 'Reseller deleted successfully'
    });
  } catch (error) {
    console.error('Delete reseller error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/stores/:storeId/resellers
app.get('/api/stores/:storeId/resellers', authMiddleware, async (req, res) => {
  try {
    const { storeId } = req.params;

    // Verify store exists
    const [store] = await db.execute('SELECT id, name FROM stores WHERE id = ?', [storeId]);
    if (store.length === 0) {
      return res.status(404).json({ error: 'Store not found' });
    }

    // Get resellers that are directly assigned to this store
    const [resellers] = await db.execute(
      `SELECT id, name, phone, balance, status, store_id, created_at, updated_at
       FROM resellers 
       WHERE store_id = ? AND status = 1
       ORDER BY name`,
      [storeId]
    );

    res.json({
      store: store[0],
      resellers: resellers
    });
  } catch (error) {
    console.error('Get store resellers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/warehouses/:warehouseId/delivery-drivers
app.get('/api/warehouses/:warehouseId/delivery-drivers', authMiddleware, async (req, res) => {
  try {
    const { warehouseId } = req.params;

    // Verify warehouse exists
    const [warehouse] = await db.execute('SELECT id, name FROM warehouses WHERE id = ? AND is_active = 1', [warehouseId]);
    if (warehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Get delivery drivers for this warehouse
    const [drivers] = await db.execute(
      `SELECT id, name, phone, balance, status, warehouse_id, created_at, updated_at
       FROM delivery_drivers 
       WHERE warehouse_id = ? AND status = 1
       ORDER BY name`,
      [warehouseId]
    );

    res.json({
      warehouse: warehouse[0],
      drivers: drivers
    });
  } catch (error) {
    console.error('Get delivery drivers error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/warehouses/:warehouseId/delivery-drivers
app.post('/api/warehouses/:warehouseId/delivery-drivers', authMiddleware, async (req, res) => {
  try {
    const { warehouseId } = req.params;
    const { name, phone, balance = 0 } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    // Verify warehouse exists
    const [warehouse] = await db.execute('SELECT id FROM warehouses WHERE id = ? AND is_active = 1', [warehouseId]);
    if (warehouse.length === 0) {
      return res.status(404).json({ error: 'Warehouse not found' });
    }

    // Create new delivery driver
    const [result] = await db.execute(
      `INSERT INTO delivery_drivers (name, phone, balance, status, warehouse_id, created_at)
       VALUES (?, ?, ?, 1, ?, NOW())`,
      [name, phone, balance, warehouseId]
    );

    // Get the created driver
    const [newDriver] = await db.execute(
      `SELECT id, name, phone, balance, status, warehouse_id, created_at
       FROM delivery_drivers WHERE id = ?`,
      [result.insertId]
    );

    res.status(201).json({
      message: 'Delivery driver created successfully',
      driver: newDriver[0]
    });
  } catch (error) {
    console.error('Create delivery driver error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/delivery-drivers/:id
app.put('/api/delivery-drivers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, balance, status } = req.body;

    // Check if driver exists
    const [existingDriver] = await db.execute('SELECT id, warehouse_id FROM delivery_drivers WHERE id = ?', [id]);
    if (existingDriver.length === 0) {
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Update driver
    const updateFields = [];
    const updateValues = [];

    if (name !== undefined) {
      updateFields.push('name = ?');
      updateValues.push(name);
    }
    if (phone !== undefined) {
      updateFields.push('phone = ?');
      updateValues.push(phone);
    }
    if (balance !== undefined) {
      updateFields.push('balance = ?');
      updateValues.push(balance);
    }
    if (status !== undefined) {
      updateFields.push('status = ?');
      updateValues.push(status);
    }

    if (updateFields.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updateFields.push('updated_at = NOW()');
    updateValues.push(id);

    await db.execute(
      `UPDATE delivery_drivers SET ${updateFields.join(', ')} WHERE id = ?`,
      updateValues
    );

    // Get updated driver
    const [updatedDriver] = await db.execute(
      `SELECT id, name, phone, balance, status, warehouse_id, created_at, updated_at
       FROM delivery_drivers WHERE id = ?`,
      [id]
    );

    res.json({
      message: 'Delivery driver updated successfully',
      driver: updatedDriver[0]
    });
  } catch (error) {
    console.error('Update delivery driver error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/delivery-drivers/:id
app.delete('/api/delivery-drivers/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Check if driver exists
    const [existingDriver] = await db.execute('SELECT id FROM delivery_drivers WHERE id = ?', [id]);

    if (existingDriver.length === 0) {
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Soft delete by setting status to 0
    await db.execute('UPDATE delivery_drivers SET status = 0, updated_at = NOW() WHERE id = ?', [id]);

    res.json({
      message: 'Delivery driver deleted successfully'
    });
  } catch (error) {
    console.error('Delete delivery driver error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Start server and initialize database

// Delivery Operations Routes

// GET /api/delivery-operations/:driver_id - Get driver operations with optional filters
app.get('/api/delivery-operations/:driver_id', authMiddleware, async (req, res) => {
  try {
    const { driver_id } = req.params;
    const { type, start_date, end_date } = req.query;

    // Verify driver exists
    const [driver] = await db.execute(
      'SELECT id, name FROM delivery_drivers WHERE id = ? AND status = 1',
      [driver_id]
    );
    if (driver.length === 0) {
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Build query based on filters
    let query = `SELECT do.id, do.delivery_driver_id, do.stock_receipt_id, do.sum, do.currency, do.rate, do.converted_sum, do.type, do.date, do.note,
                    dd.name as driver_name, sr.total_amount as receipt_amount
             FROM delivery_operations do
             LEFT JOIN delivery_drivers dd ON do.delivery_driver_id = dd.id
             LEFT JOIN stock_receipts sr ON do.stock_receipt_id = sr.id
             WHERE do.delivery_driver_id = ?`;

    const queryParams = [driver_id];

    // Add type filter if provided
    if (type) {
      query += ' AND do.type = ?';
      queryParams.push(type);
    }

    // Add date range filters if provided
    if (start_date) {
      query += ' AND do.date >= ?';
      queryParams.push(start_date);
    }

    if (end_date) {
      query += ' AND do.date <= ?';
      queryParams.push(end_date);
    }

    query += ' ORDER BY do.date DESC';

    const [operations] = await db.execute(query, queryParams);

    res.json(operations);
  } catch (error) {
    console.error('Get delivery operations error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// PUT /api/delivery-operations/receipt/:receipt_id/delivery-cost - Update delivery cost for a receipt
app.put('/api/delivery-operations/receipt/:receipt_id/delivery-cost', authMiddleware, async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { receipt_id } = req.params;
    const { delivery_cost, currency, rate, delivery_driver_id } = req.body;

    if (delivery_cost === undefined || delivery_cost === null) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ error: 'Delivery cost is required' });
    }

    if (delivery_cost <= 0) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ error: 'Delivery cost must be greater than 0' });
    }

    if (rate !== undefined && rate !== null && rate <= 0) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ error: 'Rate must be greater than 0' });
    }

    await connection.beginTransaction();

    // Check if receipt exists
    const [receipt] = await connection.execute(
      'SELECT id, delivery_driver_id, total_amount FROM stock_receipts WHERE id = ?',
      [receipt_id]
    );

    if (receipt.length === 0) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ error: 'Receipt not found' });
    }

    // Verify driver exists
    const [driver] = await connection.execute(
      'SELECT id FROM delivery_drivers WHERE id = ? AND status = 1',
      [delivery_driver_id]
    );
    if (driver.length === 0) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Check if a RECEIPT operation already exists for this receipt
    const [existingOp] = await connection.execute(
      'SELECT id, currency, rate, converted_sum FROM delivery_operations WHERE stock_receipt_id = ? AND type = ?',
      [receipt_id, 'RECEIPT']
    );

    if (existingOp.length > 0) {
      // Update existing operation - use provided currency or keep existing one
      const finalCurrency = currency !== undefined ? currency : existingOp[0].currency;
      await connection.execute(
        'UPDATE delivery_operations SET sum = ?, currency = ?, rate = ?, converted_sum = ?, delivery_driver_id = ? WHERE id = ?',
        [delivery_cost, finalCurrency, rate || null, rate ? (receipt[0].total_amount / rate) : null, delivery_driver_id, existingOp[0].id]
      );
    } else {
      // Create new RECEIPT operation
      const convertedAmount = rate ? (receipt[0].total_amount / rate) : null;
      await connection.execute(
        'INSERT INTO delivery_operations (delivery_driver_id, stock_receipt_id, sum, currency, rate, converted_sum, type) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [delivery_driver_id, receipt_id, delivery_cost, currency || null, rate || null, convertedAmount, 'RECEIPT']
      );
    }

    // Keep the receipt's own rate in sync so the next receipt picks up the corrected rate
    if (rate) {
      await connection.execute('UPDATE stock_receipts SET rate_to_usd = ? WHERE id = ?', [rate, receipt_id]);
    }

    // Update the receipt's delivery_driver_id if different
    if (receipt[0].delivery_driver_id !== delivery_driver_id) {
      await connection.execute(
        'UPDATE stock_receipts SET delivery_driver_id = ? WHERE id = ?',
        [delivery_driver_id, receipt_id]
      );
    }

    const newBalance = await recalcDeliveryDriverBalance(connection, delivery_driver_id);

    await connection.commit();
    connection.release();

    res.json({
      message: 'Delivery cost updated successfully',
      delivery_cost: delivery_cost,
      currency: currency !== undefined ? currency : existingOp[0]?.currency,
      rate: rate || null,
      converted_sum: rate ? (receipt[0].total_amount / rate) : null,
      receipt_id: parseInt(receipt_id),
      new_balance: newBalance
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error('Update delivery cost error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/delivery-operations/:driver_id/payment - Record payment to driver
app.post('/api/delivery-operations/:driver_id/payment', authMiddleware, async (req, res) => {
  const connection = await db.getConnection();
  try {
    const { driver_id } = req.params;
    const { amount, note } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }

    await connection.beginTransaction();

    // Verify driver exists
    const [driver] = await connection.execute(
      'SELECT id, name, balance FROM delivery_drivers WHERE id = ? AND status = 1',
      [driver_id]
    );
    if (driver.length === 0) {
      await connection.rollback();
      connection.release();
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Create PAYMENT operation (no stock_receipt_id for payments)
    const [result] = await connection.execute(
      'INSERT INTO delivery_operations (delivery_driver_id, stock_receipt_id, sum, type, note) VALUES (?, NULL, ?, ?, ?)',
      [driver_id, amount, 'PAYMENT', note || null]
    );

    // Get current balance calculation
    const [balanceResult] = await connection.execute(
      `SELECT 
        COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) - 
        COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN sum ELSE 0 END), 0) as balance
       FROM delivery_operations 
       WHERE delivery_driver_id = ?`,
      [driver_id]
    );

    const currentBalance = parseFloat(balanceResult[0].balance);
    
    // Update driver's balance in delivery_drivers table
    await connection.execute(
      'UPDATE delivery_drivers SET balance = ? WHERE id = ?',
      [currentBalance, driver_id]
    );

    await connection.commit();
    connection.release();

    res.status(201).json({
      id: result.insertId,
      message: 'Payment recorded successfully',
      payment: {
        delivery_driver_id: parseInt(driver_id),
        amount: amount,
        note: note || null,
        balance: currentBalance
      }
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error('Record delivery payment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/delivery-operations/:driver_id/statistics - Get driver statistics
app.get('/api/delivery-operations/:driver_id/statistics', authMiddleware, async (req, res) => {
  try {
    const { driver_id } = req.params;

    // Verify driver exists
    const [driver] = await db.execute(
      'SELECT id, name FROM delivery_drivers WHERE id = ? AND status = 1',
      [driver_id]
    );
    if (driver.length === 0) {
      return res.status(404).json({ error: 'Delivery driver not found' });
    }

    // Get statistics
    const [stats] = await db.execute(
      `SELECT 
        COUNT(CASE WHEN type = 'RECEIPT' THEN 1 END) as total_receipts,
        COUNT(CASE WHEN type = 'PAYMENT' THEN 1 END) as total_payments,
        COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) as total_receipt_amount,
        COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN sum ELSE 0 END), 0) as total_payment_amount,
        (COALESCE(SUM(CASE WHEN type = 'RECEIPT' THEN sum ELSE 0 END), 0) - 
         COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN sum ELSE 0 END), 0)) as balance
       FROM delivery_operations 
       WHERE delivery_driver_id = ?`,
      [driver_id]
    );

    res.json({
      driver: {
        id: parseInt(driver_id),
        name: driver[0].name
      },
      statistics: {
        total_receipts: stats[0].total_receipts,
        total_payments: stats[0].total_payments,
        total_receipt_amount: parseFloat(stats[0].total_receipt_amount),
        total_payment_amount: parseFloat(stats[0].total_payment_amount),
        balance: parseFloat(stats[0].balance)
      }
    });
  } catch (error) {
    console.error('Get driver statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

const startServer = async () => {
  try {
    // Test database connection
    await db.execute('SELECT 1');
    console.log('Database connected successfully');

    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

startServer();

module.exports = app;

