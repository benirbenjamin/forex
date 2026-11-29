// Crypto P2P Engine (Buy & Sell USDT, Inventory Deduction, AI Receipt Proof Verification, Order Flow)
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('./db');
const { uploadToGoogleDrive, getGoogleDriveConfig } = require('./gdrive');
const { getUsdToRwfRate } = require('./currency');

// Track Admin Last Active Presence
let adminLastSeen = new Date();
let isAdminOnline = true;

function touchAdminPresence() {
  adminLastSeen = new Date();
  isAdminOnline = true;
}

function getAdminPresence() {
  const now = new Date();
  const diffMinutes = Math.floor((now - adminLastSeen) / 60000);
  if (diffMinutes < 5) {
    return { isOnline: true, statusText: 'Online (Support Agent Active)' };
  } else if (diffMinutes < 60) {
    return { isOnline: false, statusText: `Active ${diffMinutes} min ago` };
  } else {
    return { isOnline: false, statusText: 'Offline (Will respond soon)' };
  }
}

// Normalize a DB/memory order row (snake_case) into a stable shape that carries
// both the original snake_case fields and camelCase aliases the UI reads.
function mapP2POrder(o) {
  if (!o) return o;
  const num = (v) => (v == null ? v : Number(v));
  const proof = o.proof_screenshot_url || o.proofScreenshotUrl || o.screenshotProofUrl || null;
  return {
    ...o,
    type: o.order_type || o.type || 'buy',
    cryptoAmount: num(o.crypto_amount != null ? o.crypto_amount : o.cryptoAmount),
    pricePerUnit: num(o.price_per_unit != null ? o.price_per_unit : o.pricePerUnit),
    feeAmount: num(o.fee_amount != null ? o.fee_amount : o.feeAmount),
    fiatAmount: num(o.total_fiat != null ? o.total_fiat : o.fiatAmount),
    fiatCurrency: o.fiat_currency || o.fiatCurrency || 'RWF',
    userWalletAddress: o.user_wallet_address || o.userWalletAddress || '',
    userPaymentDetails: o.admin_notes || o.userPaymentDetails || '',
    proofScreenshotUrl: proof,
    screenshotProofUrl: proof,
    txHash: o.tx_hash || o.txHash || '',
    adminProofUrl: o.admin_proof_url || o.adminProofUrl || '',
    createdAt: o.created_at || o.createdAt,
    status: o.status
  };
}

// Get P2P portal settings & current available inventory
async function getP2PInfo() {
  let inv;
  let paymentMethods = [];
  let adminWallets = [];
  const rate = await getUsdToRwfRate();

  if (db.isConnectedToPostgres()) {
    const invRes = await db.query('SELECT * FROM p2p_inventory LIMIT 1');
    inv = invRes.rows[0];

    const pmRes = await db.query('SELECT * FROM p2p_payment_methods WHERE is_active = TRUE');
    paymentMethods = pmRes.rows;

    const wRes = await db.query('SELECT * FROM p2p_admin_wallets WHERE is_active = TRUE');
    adminWallets = wRes.rows;
  } else {
    inv = db.memoryStore.p2p_inventory[0];
    paymentMethods = db.memoryStore.p2p_payment_methods.filter(p => p.is_active);
    adminWallets = db.memoryStore.p2p_admin_wallets.filter(w => w.is_active);
  }

  // Admin-configured deposit details & recommended brokers (platform_settings)
  let p2pDeposit = null;
  let recommendedBrokers = [];
  try {
    if (db.isConnectedToPostgres()) {
      const sRes = await db.query("SELECT key, value FROM platform_settings WHERE key IN ('p2p_deposit','recommended_brokers')");
      for (const r of sRes.rows) {
        let v = r.value;
        if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) {} }
        if (r.key === 'p2p_deposit') p2pDeposit = v;
        if (r.key === 'recommended_brokers') recommendedBrokers = v || [];
      }
    } else {
      const ps = db.memoryStore.platform_settings || {};
      p2pDeposit = ps.p2p_deposit || null;
      recommendedBrokers = ps.recommended_brokers || [];
    }
  } catch (e) {}

  const adminPaymentDetails = p2pDeposit ? {
    momo: p2pDeposit.momo || null,
    airtel: p2pDeposit.airtel || null,
    bank: p2pDeposit.bank || null,
    trc20: p2pDeposit.trc20 || null
  } : null;

  const sellPriceUsd = inv ? +inv.sell_price_usd : 1.00;
  const buyPriceUsd = inv ? +inv.buy_price_usd : 1.00;
  const availableInventory = inv ? +inv.available_inventory : 1000.00;
  const feeType = inv ? inv.fee_type : 'percent';
  const feeAmount = inv ? +inv.fee_amount : 2.00;

  return {
    symbol: 'USDT',
    availableInventory,
    sellPriceUsd,
    sellPriceRwf: Math.round(sellPriceUsd * rate),
    buyPriceUsd,
    buyPriceRwf: Math.round(buyPriceUsd * rate),
    exchangeRateRwf: rate,
    feeConfig: { type: feeType, amount: feeAmount },
    paymentMethods,
    adminWallets,
    adminPaymentDetails,
    recommendedBrokers,
    p2pDeposit,
    adminPresence: getAdminPresence(),
    trc20Notice: 'Provide TRC20 wallet address. Note that the wrong address may result into losing money, no money-back guarantee.'
  };
}

// User Initiates P2P Buy Order
async function createBuyOrder(userId, { cryptoAmount, fiatCurrency, userWalletAddress }) {
  const amount = parseFloat(cryptoAmount);
  if (!amount || amount <= 0) {
    throw new Error('Please enter a valid USDT amount to buy.');
  }

  if (!userWalletAddress || userWalletAddress.trim().length < 15) {
    throw new Error('Valid TRC20 wallet address is required.');
  }

  const info = await getP2PInfo();

  if (amount > info.availableInventory) {
    throw new Error(`Insufficient inventory. Maximum available is ${info.availableInventory} USDT.`);
  }

  const currency = (fiatCurrency || 'USD').toUpperCase();
  const pricePerUnit = currency === 'RWF' ? info.sellPriceRwf : info.sellPriceUsd;

  // Calculate Fee
  let fee = 0;
  if (info.feeConfig.type === 'flat') {
    fee = currency === 'RWF' ? info.feeConfig.amount * info.exchangeRateRwf : info.feeConfig.amount;
  } else {
    fee = (amount * pricePerUnit) * (info.feeConfig.amount / 100);
  }

  const totalFiat = +(amount * pricePerUnit + fee).toFixed(2);

  let newOrder;
  if (db.isConnectedToPostgres()) {
    // 1. Deduct Inventory
    await db.query('UPDATE p2p_inventory SET available_inventory = available_inventory - $1', [amount]);

    // 2. Insert Order
    const res = await db.query(
      `INSERT INTO p2p_orders 
       (user_id, order_type, crypto_symbol, crypto_amount, price_per_unit, fee_amount, total_fiat, fiat_currency, user_wallet_address, status)
       VALUES ($1, 'buy', 'USDT', $2, $3, $4, $5, $6, $7, 'pending_payment')
       RETURNING *`,
      [userId, amount, pricePerUnit, fee, totalFiat, currency, userWalletAddress.trim()]
    );
    newOrder = res.rows[0];

    // 3. Create Admin Notification with Alert
    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'p2p_order', $3)`,
      ['New P2P Buy Order Placed', `User requested to buy ${amount} USDT (${totalFiat} ${currency}).`, newOrder.id]
    );
  } else {
    const inv = db.memoryStore.p2p_inventory[0];
    if (inv) {
      inv.available_inventory = Math.max(0, inv.available_inventory - amount);
    }

    newOrder = {
      id: 'p2p-' + Date.now(),
      user_id: userId,
      order_type: 'buy',
      crypto_symbol: 'USDT',
      crypto_amount: amount,
      price_per_unit: pricePerUnit,
      fee_amount: fee,
      total_fiat: totalFiat,
      fiat_currency: currency,
      user_wallet_address: userWalletAddress.trim(),
      status: 'pending_payment',
      proof_screenshot_url: null,
      proof_analysis_status: null,
      created_at: new Date()
    };
    if (!db.memoryStore.p2p_orders) db.memoryStore.p2p_orders = [];
    db.memoryStore.p2p_orders.unshift(newOrder);

    if (!db.memoryStore.admin_notifications) db.memoryStore.admin_notifications = [];
    db.memoryStore.admin_notifications.unshift({
      id: 'notif-' + Date.now(),
      title: 'New P2P Buy Order Placed',
      message: `User requested to buy ${amount} USDT (${totalFiat} ${currency}).`,
      type: 'p2p_order',
      reference_id: newOrder.id,
      is_read: false,
      created_at: new Date()
    });
    db.saveLocalStore();
  }

  return {
    order: mapP2POrder(newOrder),
    info
  };
}

// User Uploads Payment Screenshot -> AI Analyzes & Verifies
async function uploadAndVerifyScreenshot(orderId, userId, filePath, originalFilename, mimeType, fileSize) {
  if (fileSize > 5 * 1024 * 1024) {
    throw new Error('Screenshot file size exceeds 5MB limit. Please upload a smaller image.');
  }

  // OCR verification removed — accept the uploaded screenshot as-is for manual
  // admin review. A screenshot is required before the user can confirm payment.
  const analysis = { ocrDisabled: true, note: 'Manual review required' };

  // Upload to Google Drive / local fallback
  const uploaded = await uploadToGoogleDrive(filePath, originalFilename, mimeType);

  // Update order record
  if (db.isConnectedToPostgres()) {
    await db.query(
      `UPDATE p2p_orders 
       SET proof_screenshot_url = $1, proof_analysis_status = 'uploaded', proof_analysis_result = $2, updated_at = NOW() 
       WHERE id = $3`,
      [uploaded.url, JSON.stringify(analysis), orderId]
    );

    // Alert Admin
    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'p2p_screenshot', $3)`,
      ['Payment Screenshot Uploaded', `A payment receipt was submitted for P2P Order #${orderId} (manual review needed).`, orderId]
    );
  } else {
    const ord = db.memoryStore.p2p_orders.find(o => o.id === orderId);
    if (ord) {
      ord.proof_screenshot_url = uploaded.url;
      ord.proof_analysis_status = 'uploaded';
      ord.proof_analysis_result = analysis;
    }
    db.saveLocalStore();
  }

  return {
    verified: true,
    uploaded: true,
    proofUrl: uploaded.url,
    analysis,
    message: 'Payment screenshot uploaded! You can now click "I have sent money".'
  };
}

// Store an uploaded payment screenshot directly (data URL) — no filesystem, safe
// on serverless/read-only hosts (e.g. Vercel /var/task). Used by the React app.
async function saveScreenshotData(orderId, userId, dataUrl, originalFilename, fileSize) {
  if (fileSize > 5 * 1024 * 1024) {
    throw new Error('Screenshot file size exceeds 5MB limit. Please upload a smaller image.');
  }
  if (!dataUrl) throw new Error('Screenshot image data is required.');

  const analysis = { ocrDisabled: true, note: 'Manual review required', filename: originalFilename || 'screenshot' };

  if (db.isConnectedToPostgres()) {
    const res = await db.query(
      `UPDATE p2p_orders SET proof_screenshot_url = $1, proof_analysis_status = 'uploaded', proof_analysis_result = $2, updated_at = NOW() WHERE id = $3 AND user_id = $4 RETURNING id`,
      [dataUrl, JSON.stringify(analysis), orderId, userId]
    );
    if (!res.rows || !res.rows.length) throw new Error('Order not found.');

    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'p2p_screenshot', $3)`,
      ['Payment Screenshot Uploaded', `A payment receipt was submitted for P2P Order #${orderId} (manual review needed).`, orderId]
    );
  } else {
    const ord = db.memoryStore.p2p_orders.find(o => o.id === orderId && o.user_id === userId);
    if (!ord) throw new Error('Order not found.');
    ord.proof_screenshot_url = dataUrl;
    ord.proof_analysis_status = 'uploaded';
    ord.proof_analysis_result = analysis;
    db.saveLocalStore();
  }

  return {
    verified: true,
    uploaded: true,
    proofUrl: dataUrl,
    analysis,
    message: 'Payment screenshot uploaded! You can now click "I have completed payment".'
  };
}

// Hybrid: upload to Google Drive when configured, otherwise store the image in
// the database as a data URL. Never writes to the read-only serverless disk.
async function saveScreenshotSmart(orderId, userId, { buffer, dataUrl, originalFilename, mimeType, fileSize }) {
  let url = dataUrl;
  let storage = 'database';
  try {
    const cfg = await getGoogleDriveConfig();
    if (cfg.clientId && cfg.clientSecret && cfg.refreshToken && buffer) {
      const tmp = path.join(os.tmpdir(), `proof_${String(orderId).replace(/[^a-zA-Z0-9_-]/g, '')}_${Date.now()}`);
      fs.writeFileSync(tmp, buffer);
      try {
        const up = await uploadToGoogleDrive(tmp, originalFilename || 'screenshot', mimeType || 'image/jpeg');
        if (up && up.storage === 'google_drive' && up.url) {
          url = up.url;
          storage = 'google_drive';
        }
      } finally {
        try { fs.unlinkSync(tmp); } catch (e) {}
      }
    }
  } catch (e) {
    // fall back to database storage
  }
  const result = await saveScreenshotData(orderId, userId, url, originalFilename, fileSize);
  return { ...result, storage };
}

// User Clicks "I have sent money" (Only enabled if verified screenshot exists)
async function confirmUserSentPayment(orderId, userId) {
  let order;
  if (db.isConnectedToPostgres()) {
    const res = await db.query('SELECT * FROM p2p_orders WHERE id = $1 AND user_id = $2 LIMIT 1', [orderId, userId]);
    order = res.rows[0];
  } else {
    order = db.memoryStore.p2p_orders.find(o => o.id === orderId && o.user_id === userId);
  }

  if (!order) throw new Error('Order not found.');

  if (!order.proof_screenshot_url) {
    throw new Error('Please upload your payment screenshot before confirming you have paid.');
  }

  if (db.isConnectedToPostgres()) {
    await db.query(
      `UPDATE p2p_orders SET status = 'payment_sent', updated_at = NOW() WHERE id = $1`,
      [orderId]
    );

    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'p2p_payment_sent', $3)`,
      ['User Confirmed: I Sent Money', `Trader confirmed payment for P2P Order #${orderId}. Please verify receipt in your account.`, orderId]
    );
  } else {
    order.status = 'payment_sent';
    db.saveLocalStore();
  }

  return { success: true, status: 'payment_sent', message: 'Admin notified! Waiting for payment confirmation.' };
}

// Admin Confirms: "Payment Received, Processing Order"
async function adminConfirmPaymentReceived(orderId, adminId) {
  touchAdminPresence();

  if (db.isConnectedToPostgres()) {
    await db.query(
      `UPDATE p2p_orders SET status = 'payment_received', updated_at = NOW() WHERE id = $1`,
      [orderId]
    );
  } else {
    const o = db.memoryStore.p2p_orders.find(x => x.id === orderId);
    if (o) o.status = 'payment_received';
    db.saveLocalStore();
  }

  return { success: true, status: 'payment_received', message: 'Payment confirmed. Status changed to processing.' };
}

// Admin Confirms: "I Sent Crypto" -> Status becomes "Crypto Released"
async function adminConfirmCryptoSent(orderId, adminId, txHash, adminProofUrl) {
  touchAdminPresence();

  if (db.isConnectedToPostgres()) {
    // Note: the admin does NOT need to provide a transaction hash. We only set
    // status + optional proof. (tx_hash is not required and may not exist as a column.)
    await db.query(
      `UPDATE p2p_orders 
       SET status = 'crypto_released', admin_proof_url = $1, updated_at = NOW() 
       WHERE id = $2`,
      [adminProofUrl || null, orderId]
    );
  } else {
    const o = db.memoryStore.p2p_orders.find(x => x.id === orderId);
    if (o) {
      o.status = 'crypto_released';
      if (txHash) o.tx_hash = txHash;
      o.admin_proof_url = adminProofUrl;
    }
    db.saveLocalStore();
  }

  return { success: true, status: 'crypto_released', message: 'Crypto release confirmed to trader.' };
}

// User Submits Dispute: "Not Received (Claim)"
async function submitDisputeClaim(orderId, userId, { disputeTxId, disputeHash, disputeReason }) {
  if (!disputeTxId || !disputeHash || !disputeReason) {
    throw new Error('Transaction ID, network hash, and claim explanation are required to file a dispute.');
  }

  if (db.isConnectedToPostgres()) {
    await db.query(
      `UPDATE p2p_orders 
       SET status = 'disputed', dispute_tx_id = $1, dispute_hash = $2, dispute_reason = $3, updated_at = NOW() 
       WHERE id = $4 AND user_id = $5`,
      [disputeTxId, disputeHash, disputeReason, orderId, userId]
    );

    // Urgent notification to admin
    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'dispute', $3)`,
      ['🚨 P2P Crypto Claim Dispute Filed', `Trader filed a dispute on Order #${orderId}. Reason: ${disputeReason}. Hash: ${disputeHash}`, orderId]
    );
  } else {
    const o = db.memoryStore.p2p_orders.find(x => x.id === orderId && x.user_id === userId);
    if (o) {
      o.status = 'disputed';
      o.dispute_tx_id = disputeTxId;
      o.dispute_hash = disputeHash;
      o.dispute_reason = disputeReason;
    }
    db.saveLocalStore();
  }

  return { success: true, status: 'disputed', message: 'Dispute submitted! Admin team has been urgently notified.' };
}

// User Initiates P2P Sell Order (Selling USDT to Admin)
async function createSellOrder(userId, { cryptoAmount, fiatCurrency, userPaymentDetails }) {
  const amount = parseFloat(cryptoAmount);
  if (!amount || amount <= 0) {
    throw new Error('Please enter a valid USDT amount to sell.');
  }

  if (!userPaymentDetails || userPaymentDetails.trim().length < 8) {
    throw new Error('Please provide your bank or mobile money receiving account details.');
  }

  const info = await getP2PInfo();
  const currency = (fiatCurrency || 'USD').toUpperCase();
  const pricePerUnit = currency === 'RWF' ? info.buyPriceRwf : info.buyPriceUsd;

  let fee = 0;
  if (info.feeConfig.type === 'flat') {
    fee = currency === 'RWF' ? info.feeConfig.amount * info.exchangeRateRwf : info.feeConfig.amount;
  } else {
    fee = (amount * pricePerUnit) * (info.feeConfig.amount / 100);
  }

  const totalFiat = Math.max(0, +(amount * pricePerUnit - fee).toFixed(2));

  let newOrder;
  if (db.isConnectedToPostgres()) {
    const res = await db.query(
      `INSERT INTO p2p_orders 
       (user_id, order_type, crypto_symbol, crypto_amount, price_per_unit, fee_amount, total_fiat, fiat_currency, admin_notes, status)
       VALUES ($1, 'sell', 'USDT', $2, $3, $4, $5, $6, $7, 'pending_crypto')
       RETURNING *`,
      [userId, amount, pricePerUnit, fee, totalFiat, currency, userPaymentDetails.trim()]
    );
    newOrder = res.rows[0];

    await db.query(
      `INSERT INTO admin_notifications (title, message, type, reference_id)
       VALUES ($1, $2, 'p2p_sell', $3)`,
      ['New P2P Sell Order Placed', `Trader wants to sell ${amount} USDT for ${totalFiat} ${currency}.`, newOrder.id]
    );
  } else {
    newOrder = {
      id: 'p2p-sell-' + Date.now(),
      user_id: userId,
      order_type: 'sell',
      crypto_symbol: 'USDT',
      crypto_amount: amount,
      price_per_unit: pricePerUnit,
      fee_amount: fee,
      total_fiat: totalFiat,
      fiat_currency: currency,
      admin_notes: userPaymentDetails.trim(),
      status: 'pending_crypto',
      created_at: new Date()
    };
    if (!db.memoryStore.p2p_orders) db.memoryStore.p2p_orders = [];
    db.memoryStore.p2p_orders.unshift(newOrder);

    if (!db.memoryStore.admin_notifications) db.memoryStore.admin_notifications = [];
    db.memoryStore.admin_notifications.unshift({
      id: 'notif-sell-' + Date.now(),
      title: 'New P2P Sell Order Placed',
      message: `Trader wants to sell ${amount} USDT for ${totalFiat} ${currency}.`,
      type: 'p2p_sell',
      reference_id: newOrder.id,
      is_read: false,
      created_at: new Date()
    });
    db.saveLocalStore();
  }

  return {
    order: mapP2POrder(newOrder),
    adminDepositWallet: info.adminWallets[0] || { address: 'TYDzsYUE286846286TT123498877TRC20ADMIN', network: 'TRC20' },
    totalFiat,
    currency
  };
}

module.exports = {
  getP2PInfo,
  createBuyOrder,
  uploadAndVerifyScreenshot,
  saveScreenshotData,
  saveScreenshotSmart,
  confirmUserSentPayment,
  adminConfirmPaymentReceived,
  adminConfirmCryptoSent,
  submitDisputeClaim,
  createSellOrder,
  touchAdminPresence,
  getAdminPresence,
  mapP2POrder
};
