import dotenv from 'dotenv';
import fs from 'fs/promises';
import path from 'path';

// Minimal Vision OCR tester using OpenAI Chat Completions (Vision)
// Usage:
//   OPENAI_API_KEY=... node src/vision_test.js "<IMAGE_URL>"
// Outputs extracted text to stdout (plain text). Exit code 0 on success; 1 on error.

dotenv.config();

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const APP_URL = process.env.APP_URL || 'https://github.com/dtinth/QuotePilot';

function toMimeType(filePath) {
  const ext = (path.extname(String(filePath)).toLowerCase() || '').replace('.', '');
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return 'image/png';
  }
}

async function extractTextFromImageUrl(imageUrlOrPath) {
  if (!OPENROUTER_API_KEY) throw new Error('Missing OPENROUTER_API_KEY');
  if (!imageUrlOrPath) throw new Error('Missing image URL or file path');

  let imageRef = String(imageUrlOrPath);
  if (!/^https?:\/\//i.test(imageRef)) {
    // Treat as local file path → convert to data URL
    const buf = await fs.readFile(imageRef);
    const mime = toMimeType(imageRef);
    const b64 = buf.toString('base64');
    imageRef = `data:${mime};base64,${b64}`;
  }

  const body = {
    model: process.env.OCR_MODEL || 'gpt-4o-mini',
    temperature: 0,
    messages: [
      {
        role: 'system',
        content:
          'You are an OCR engine. Extract visible Thai and English text verbatim from the image. Return plain text only, no commentary.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Extract visible text. Return plain text only.' },
          { type: 'image_url', image_url: { url: imageRef } },
        ],
      },
    ],
  };

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      'HTTP-Referer': APP_URL,
      'X-Title': 'QuotePilot',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenRouter error ${res.status}: ${errText}`);
  }

  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content?.trim?.() || '';
  return text;
}

async function main() {
  try {
    const imageUrl = process.argv[2] || '';
    const text = await extractTextFromImageUrl(imageUrl);
    console.log(text);
  } catch (e) {
    console.error(String(e?.message || e));
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Run only when executed directly
  main();
}

export { extractTextFromImageUrl };


