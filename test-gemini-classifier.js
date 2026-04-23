#!/usr/bin/env node
// Usage: GEMINI_API_KEY=... node test-gemini-classifier.js
// Runs the same prompt/model the bot uses against a suite of variations.

const path = require('path');
const { GoogleGenAI } = require(path.join('/Users/rutvik/whatsapp-goodmorning-bot/node_modules/@google/genai'));

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('Set GEMINI_API_KEY in env. Example: GEMINI_API_KEY=sk-... node test-gemini-classifier.js');
  process.exit(1);
}

const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
const client = new GoogleGenAI({ apiKey });

const CLASSIFY_PROMPT = 'Classify this WhatsApp message. Answer with exactly one word: YES if the message is a "good morning" greeting (in any language — English like "good morning", "gooood morning", "gm", "morning"; Hindi transliterated like "subh prabhat", "suprabhat"; Hindi in Devanagari like "सुप्रभात"; or sunrise/sun emojis used as a morning greeting). Answer NO otherwise. Reply with only YES or NO, nothing else.\n\nMessage:';

// [input, expected]
const cases = [
  // English — should match
  ['good morning', true],
  ['Good Morning!', true],
  ['good morning beta', true],
  ['GOOD MORNING PAPA', true],
  ['gooood morning', true],
  ['goooooood morning papa', true],
  ['gm', true],
  ['morning!', true],
  ['mornin', true],
  ["g'morning", true],
  ['gud morning', true],
  ['goodmorning', true],
  // Hindi transliterated
  ['subh prabhat', true],
  ['Shubh Prabhat', true],
  ['suprabhat', true],
  // Devanagari
  ['सुप्रभात', true],
  ['शुभ प्रभात', true],
  // Emojis
  ['☀️', true],
  ['🌅 good day', true],
  // Compound / greeting-in-text
  ['morning son, how are you', true],
  // Should NOT match
  ['how are you', false],
  ['good night', false],
  ['good evening', false],
  ['hello', false],
  ['namaste', false],
  ['the gym was crowded', false],
  ['tomorrow morning lets meet', false],    // ← one of the regex\'s false positives
  ['god morning', false],                    // ← regex false-positive too
  ['call me when you wake up', false],
  ['its a beautiful morning here in Mumbai', false], // edge: contains morning but not a greeting
];

async function classify(text) {
  const resp = await client.models.generateContent({
    model,
    contents: `${CLASSIFY_PROMPT} ${text}`,
    config: { maxOutputTokens: 4, temperature: 0 },
  });
  const answer = (resp.text || '').trim().toUpperCase();
  return { answer, isYes: answer.startsWith('Y') };
}

(async () => {
  console.log(`Model: ${model}\n`);
  let pass = 0, fail = 0;
  const fails = [];
  for (const [input, expected] of cases) {
    try {
      const { answer, isYes } = await classify(input);
      const ok = isYes === expected;
      if (ok) pass++; else { fail++; fails.push({ input, expected, answer }); }
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(input).padEnd(50)} -> ${answer.padEnd(4)} (want ${expected ? 'YES' : 'NO'})`);
    } catch (err) {
      fail++;
      fails.push({ input, expected, err: err.message });
      console.log(`ERR   ${JSON.stringify(input)} -> ${err.message}`);
    }
  }
  console.log(`\n${pass}/${cases.length} passed, ${fail} failed`);
  if (fails.length) {
    console.log('\nFailures:');
    for (const f of fails) console.log(`  ${JSON.stringify(f.input)}: got ${f.answer || f.err}, expected ${f.expected ? 'YES' : 'NO'}`);
  }
})();
