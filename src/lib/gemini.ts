import { GoogleGenerativeAI } from '@google/generative-ai';
import dotenv from 'dotenv';

dotenv.config();

const apiKey = process.env.GEMINI_API_KEY || '';

/**
 * Single source of truth for the Gemini model used across every AI service.
 * Override with GEMINI_MODEL if Google retires the default.
 */
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

export const genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;
export const isAiEnabled = genAI !== null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Generates text with one retry. JSON mode asks Gemini for a raw JSON
 * response, which removes most of the ```json fence / preamble noise.
 */
export async function generateText(prompt: string, json = false): Promise<string> {
  if (!genAI) {
    throw new Error('GEMINI_API_KEY is not configured.');
  }

  const model = genAI.getGenerativeModel({
    model: GEMINI_MODEL,
    ...(json ? { generationConfig: { responseMimeType: 'application/json' } } : {})
  });

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await model.generateContent(prompt);
      return response.response.text();
    } catch (error) {
      lastError = error;
      if (attempt === 0) await sleep(800);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Gemini request failed.');
}

/**
 * Parses a Gemini JSON response, tolerating markdown fences and leading prose.
 */
export function parseJsonResponse<T>(text: string): T {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const objectStart = cleaned.indexOf('{');
    const arrayStart = cleaned.indexOf('[');
    const start =
      objectStart === -1 ? arrayStart : arrayStart === -1 ? objectStart : Math.min(objectStart, arrayStart);
    const endChar = start >= 0 && cleaned[start] === '[' ? ']' : '}';
    const end = cleaned.lastIndexOf(endChar);

    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
  }

  throw new Error('AI response was not valid JSON.');
}
