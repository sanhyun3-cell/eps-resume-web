const SUPABASE_URL = process.env.SUPABASE_URL || 'https://frrspurafirjskuscgmo.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZycnNwdXJhZmlyanNrdXNjZ21vIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTExODc4NTUsImV4cCI6MjEwNjc2Mzg1NX0.i7YpBqWkWGfzwAJvIhtasIzNJeDols9ZDFzI04RK690';

const MAX_FILE_SIZE = 3 * 1024 * 1024; // 3MB
const ALLOWED_EXTENSIONS = ['pdf', 'doc', 'docx', 'jpg', 'jpeg', 'png'];
const MIME_BY_EXT = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png'
};

function readRawBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalLength = 0;

        req.on('data', (chunk) => {
            totalLength += chunk.length;
            if (totalLength > maxBytes) {
                const err = new Error('File size must be 3MB or less.');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            resolve(Buffer.concat(chunks));
        });

        req.on('error', (err) => {
            reject(err);
        });
    });
}

async function parseErrorResponse(res) {
    const text = await res.text();
    try {
        const parsed = JSON.parse(text);
        return parsed.message || parsed.error || parsed.msg || text;
    } catch {
        return text || res.statusText || 'Unknown error';
    }
}

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Upload-Meta');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        const rawMeta = req.headers['x-upload-meta'];
        if (!rawMeta) {
            return res.status(400).json({ error: 'Missing upload metadata.' });
        }

        let meta;
        try {
            meta = JSON.parse(decodeURIComponent(rawMeta));
        } catch {
            return res.status(400).json({ error: 'Invalid upload metadata.' });
        }

        const country = String(meta.country || '').trim();
        const epsId = String(meta.epsId || '').trim();
        const fullName = String(meta.fullName || '').trim();
        const agency = String(meta.agency || '').trim();
        const phone = String(meta.phone || '').trim();
        const password = String(meta.password || '');
        const fileName = String(meta.fileName || '');
        const fileType = String(meta.fileType || '');

        if (!country || !epsId || !fullName || !phone || !password || !fileName) {
            return res.status(400).json({ error: 'Required fields are missing.' });
        }

        const ext = fileName.includes('.') ? fileName.split('.').pop().toLowerCase() : '';
        if (!ALLOWED_EXTENSIONS.includes(ext)) {
            return res.status(400).json({
                error: 'Only PDF, Word (DOC/DOCX), JPG, and PNG files are allowed.'
            });
        }

        const fileBuffer = await readRawBody(req, MAX_FILE_SIZE);
        if (!fileBuffer || fileBuffer.length === 0) {
            return res.status(400).json({ error: 'Uploaded file is empty.' });
        }

        const safeCountry = country.replace(/[^a-zA-Z0-9_-]/g, '');
        const safeEpsId = epsId.replace(/[^a-zA-Z0-9_-]/g, '') || 'user';
        const path = `${safeCountry}_${safeEpsId}_${Date.now()}.${ext}`;
        const contentType = MIME_BY_EXT[ext] || fileType || 'application/octet-stream';

        // 1. Upload file to Supabase Storage via server-side proxy
        const storageUrl = `${SUPABASE_URL}/storage/v1/object/resume_files/${encodeURIComponent(path)}`;
        const uploadRes = await fetch(storageUrl, {
            method: 'POST',
            headers: {
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Content-Type': contentType,
                'x-upsert': 'false'
            },
            body: fileBuffer
        });

        if (!uploadRes.ok) {
            const errMsg = await parseErrorResponse(uploadRes);
            return res.status(uploadRes.status >= 400 ? uploadRes.status : 502).json({
                error: `Storage upload failed (status ${uploadRes.status} - ${errMsg})`
            });
        }

        const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/resume_files/${encodeURIComponent(path)}`;
        const combinedPhoneWithAgency = agency ? `${phone} ||| ${agency}` : phone;

        // 2. Insert resume record into Supabase DB
        const dbUrl = `${SUPABASE_URL}/rest/v1/resumes`;
        const dbHeaders = {
            'apikey': SUPABASE_KEY,
            'Authorization': `Bearer ${SUPABASE_KEY}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=minimal'
        };

        let dbRes = await fetch(dbUrl, {
            method: 'POST',
            headers: dbHeaders,
            body: JSON.stringify([{
                country,
                eps_id: epsId,
                full_name: fullName,
                phone: combinedPhoneWithAgency,
                password,
                file_url: publicUrl
            }])
        });

        if (!dbRes.ok) {
            const firstErr = await parseErrorResponse(dbRes);
            if (firstErr && firstErr.includes('country')) {
                dbRes = await fetch(dbUrl, {
                    method: 'POST',
                    headers: dbHeaders,
                    body: JSON.stringify([{
                        eps_id: `[${country}] ${epsId}`,
                        full_name: fullName,
                        phone: combinedPhoneWithAgency,
                        password,
                        file_url: publicUrl
                    }])
                });
                if (!dbRes.ok) {
                    const retryErr = await parseErrorResponse(dbRes);
                    return res.status(502).json({
                        error: `Database insert failed (status ${dbRes.status} - ${retryErr})`
                    });
                }
            } else {
                return res.status(502).json({
                    error: `Database insert failed (status ${dbRes.status} - ${firstErr})`
                });
            }
        }

        return res.status(200).json({
            success: true,
            path,
            file_url: publicUrl
        });
    } catch (err) {
        const status = err && err.statusCode ? err.statusCode : 500;
        return res.status(status).json({
            error: err && err.message ? err.message : 'Unexpected server error during upload.'
        });
    }
};

module.exports.config = {
    api: {
        bodyParser: false
    }
};
