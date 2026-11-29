// Google Drive File Storage using OAuth2 Refresh Token
// Provides seamless uploads to Google Drive with resilient local disk fallback

const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const db = require('./db');

const UPLOADS_DIR = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

async function getGoogleDriveConfig() {
  let clientId = process.env.GOOGLE_DRIVE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  let clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  let refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN;
  let folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

  // Read credentials saved by the admin dashboard.
  // Dashboard stores key 'gdrive' with camelCase fields; also support the legacy
  // 'google_drive_credentials' key with snake_case fields.
  try {
    if (db.isConnectedToPostgres()) {
      const res = await db.query("SELECT key, value FROM platform_settings WHERE key IN ('gdrive','google_drive_credentials')");
      for (const r of res.rows) {
        let val = r.value;
        if (typeof val === 'string') { try { val = JSON.parse(val); } catch (e) {} }
        if (!val) continue;
        clientId = val.clientId || val.client_id || clientId;
        clientSecret = val.clientSecret || val.client_secret || clientSecret;
        refreshToken = val.refreshToken || val.refresh_token || refreshToken;
        folderId = val.folderId || val.folder_id || folderId;
      }
    } else {
      const ps = db.memoryStore.platform_settings || {};
      const val = ps.gdrive || ps.google_drive_credentials || {};
      clientId = val.clientId || val.client_id || clientId;
      clientSecret = val.clientSecret || val.client_secret || clientSecret;
      refreshToken = val.refreshToken || val.refresh_token || refreshToken;
      folderId = val.folderId || val.folder_id || folderId;
    }
  } catch (e) {}

  return { clientId, clientSecret, refreshToken, folderId };
}

async function uploadToGoogleDrive(filePath, originalFilename, mimeType) {
  const config = await getGoogleDriveConfig();

  // If Google Drive credentials are fully provided, upload to Drive
  if (config.clientId && config.clientSecret && config.refreshToken) {
    try {
      const oauth2Client = new google.auth.OAuth2(
        config.clientId,
        config.clientSecret,
        'https://developers.google.com/oauthplayground'
      );
      oauth2Client.setCredentials({ refresh_token: config.refreshToken });

      const drive = google.drive({ version: 'v3', auth: oauth2Client });

      const fileMetadata = {
        name: `fds_${Date.now()}_${originalFilename}`,
        parents: config.folderId ? [config.folderId] : []
      };

      const media = {
        mimeType: mimeType || 'image/jpeg',
        body: fs.createReadStream(filePath)
      };

      const file = await drive.files.create({
        resource: fileMetadata,
        media: media,
        fields: 'id, name, webViewLink, webContentLink'
      });

      // Make file publicly readable
      try {
        await drive.permissions.create({
          fileId: file.data.id,
          requestBody: { role: 'reader', type: 'anyone' }
        });
      } catch (permErr) {}

      console.log(`✅ File uploaded to Google Drive: ${file.data.name} (ID: ${file.data.id})`);
      return {
        url: `https://drive.google.com/uc?id=${file.data.id}&export=view`,
        viewUrl: file.data.webViewLink,
        driveFileId: file.data.id,
        storage: 'google_drive'
      };
    } catch (err) {
      console.warn('⚠️ Google Drive upload error (falling back to secure local storage):', err.message);
    }
  }

  // Fallback: Local storage in /public/uploads/
  const ext = path.extname(originalFilename) || '.jpg';
  const localFileName = `proof_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
  const targetPath = path.join(UPLOADS_DIR, localFileName);

  fs.copyFileSync(filePath, targetPath);

  return {
    url: `/uploads/${localFileName}`,
    storage: 'local'
  };
}

module.exports = {
  uploadToGoogleDrive,
  getGoogleDriveConfig,
  UPLOADS_DIR
};
