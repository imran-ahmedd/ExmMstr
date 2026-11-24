// Input schemas for the trusted server API (Phase 2 onwards). They mirror today's client forms and the limits already used by
// the legacy Cloud Function, but are STRICTER: unknown keys are rejected, sizes are bounded, enums are closed.
import { z } from 'zod';
import {
  idSchema,
  emailSchema,
  textSchema,
  longTextSchema,
  httpsUrlSchema,
  optionalText,
  langSchema,
} from './primitives.js';
import { TENANT_ROLES } from '../permissions/tenant.js';
import { PLATFORM_ROLES } from '../permissions/platform.js';

export const INSTITUTION_TYPE_IDS = [
  'school',
  'college',
  'university',
  'madrasa',
  'coaching',
  'academy',
  'training',
  'other',
];

// ---- session: the browser sends the Firebase ID token once after sign-in; the server answers with an HttpOnly cookie.
// A real Firebase ID token is signed, so it has three NON-EMPTY parts. The Firebase Auth EMULATOR issues unsigned tokens whose last
// part is empty ("header.payload."); the server accepts that shape only while it runs against an Auth emulator, which it refuses to
// do in production (src/server/env.js). This is only a cheap shape check: the Admin SDK still verifies the token.
const SIGNED_TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const EMULATOR_TOKEN = /^[\w-]+\.[\w-]+\.[\w-]*$/;
export const sessionCreateInputFor = ({ emulator = false } = {}) =>
  z
    .object({
      idToken: z
        .string()
        .min(50)
        .max(4096)
        .regex(emulator ? EMULATOR_TOKEN : SIGNED_TOKEN, 'Not a token'),
    })
    .strict();
export const sessionCreateInput = sessionCreateInputFor();

// ---- institutions
export const institutionCreateInput = z
  .object({
    name: textSchema(120, { min: 2 }),
    type: z.enum(INSTITUTION_TYPE_IDS),
    address: optionalText(300),
    phone: optionalText(40),
    email: z
      .union([emailSchema, z.literal('')])
      .optional()
      .default(''),
    website: z
      .union([httpsUrlSchema, z.literal('')])
      .optional()
      .default(''),
    logoUrl: z
      .union([httpsUrlSchema, z.literal('')])
      .optional()
      .default(''),
    info: z.string().max(2000).optional().default(''),
  })
  .strict();

export const inviteCreateInput = z
  .object({ institutionId: idSchema, email: emailSchema, role: z.enum(TENANT_ROLES) })
  .strict();
// Accepting names ONLY the invitation. Which institution, which role and which e-mail are read from the stored invitation, never from the
// request: a modified browser cannot join a different institution or pick a better role than the one it was invited with.
export const invitationAcceptInput = z.object({ invitationId: idSchema }).strict();
export const memberRoleChangeInput = z
  .object({ institutionId: idSchema, uid: idSchema, role: z.enum(TENANT_ROLES) })
  .strict();
export const memberRemoveInput = z.object({ institutionId: idSchema, uid: idSchema }).strict();

// ---- files (Phase 2 skeleton, used fully in Phase 6). No SVG, no HTML, no executables: only types listed here.
const MB = 1024 * 1024;
const IMG = ['image/png', 'image/jpeg', 'image/webp'];
export const UPLOAD_PURPOSES = {
  logo: { types: IMG, maxBytes: 2 * MB },
  avatar: { types: IMG, maxBytes: 1 * MB },
  'question-image': { types: [...IMG, 'image/gif'], maxBytes: 5 * MB },
  attachment: {
    types: [
      ...IMG,
      'application/pdf',
      'text/plain',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
    maxBytes: 15 * MB,
  },
  'voice-message': { types: ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg'], maxBytes: 10 * MB },
};
export const EXTENSIONS = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'application/pdf': ['pdf'],
  'text/plain': ['txt'],
  'text/csv': ['csv'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'audio/webm': ['webm'],
  'audio/ogg': ['ogg'],
  'audio/mp4': ['m4a', 'mp4'],
  'audio/mpeg': ['mp3'],
};

// Removes ASCII control characters (U+0000-U+001F and U+007F). Written as a loop instead of a character-class regex so no
// lint suppression is needed (a suppression comment silently stops protecting its line when a formatter moves the regex).
function stripControlChars(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out;
}

// "C:\fakepath\..\my report (final).PDF " -> "my report (final).pdf"
export function sanitizeFileName(name) {
  let n = stripControlChars(String(name ?? ''))
    .split(/[\\/]/)
    .pop()
    .trim()
    .replace(/\s+/g, ' ');
  n = n.replace(/^\.+/, '');
  const dot = n.lastIndexOf('.');
  if (dot > 0) n = n.slice(0, dot) + n.slice(dot).toLowerCase();
  return n.slice(-120);
}

export const uploadRequestInput = z
  .object({
    institutionId: idSchema,
    purpose: z.enum(Object.keys(UPLOAD_PURPOSES)),
    fileName: z.string().min(1).max(400).transform(sanitizeFileName),
    contentType: z
      .string()
      .max(120)
      .transform((s) => s.toLowerCase().trim()),
    size: z.number().int().positive(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const rule = UPLOAD_PURPOSES[v.purpose];
    if (!rule.types.includes(v.contentType))
      ctx.addIssue({ code: 'custom', path: ['contentType'], message: 'This file type is not allowed here' });
    if (v.size > rule.maxBytes)
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: `File must be at most ${Math.round(rule.maxBytes / MB)} MB`,
      });
    const ext = v.fileName.includes('.') ? v.fileName.split('.').pop() : '';
    if (!v.fileName || v.fileName === '.' || !(EXTENSIONS[v.contentType] || []).includes(ext))
      ctx.addIssue({ code: 'custom', path: ['fileName'], message: 'The file extension does not match the file type' });
  });

// ---- AI generation: the same limits the legacy Cloud Function applies
export const AI_QUESTION_TYPES = ['mcq', 'cq', 'short', 'broad', 'math', 'tf'];
export const aiGenerateInput = z
  .object({
    institutionId: idSchema,
    type: z.enum(AI_QUESTION_TYPES),
    count: z.number().int().min(1).max(20).default(5),
    subject: textSchema(120, { min: 1 }),
    className: optionalText(80),
    chapter: optionalText(160),
    topic: optionalText(160),
    objectives: longTextSchema(1500).optional().default(''),
    material: longTextSchema(12000).optional().default(''),
    difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
    language: langSchema.default('bn'),
    marks: z.number().positive().max(50).default(1),
  })
  .strict();

// ---- MFA and staff (Phase 3)
export const totpCodeInput = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{3} ?\d{3}$/, 'Enter the 6-digit code'),
  })
  .strict();
export const recoveryCodeInput = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{5}[- ]?[0-9a-fA-F]{5}$/, 'Enter a recovery code'),
  })
  .strict();
export const staffCreateInput = z
  .object({ email: emailSchema, roleId: z.enum(PLATFORM_ROLES), displayName: textSchema(80, { min: 2 }) })
  .strict();

// ---- questions (the bank)
// The browser keeps packing a question exactly as the old client did (searchText, fingerprint, `data` = the body as JSON text); the server
// validates the result field by field and adds everything that must not come from the browser: owner, status, version, timestamps, ids.
// QUESTION_TYPE_IDS mirrors src/legacy/constants/questionTypes.js; a test fails if the two lists ever differ.
export const QUESTION_TYPE_IDS = [
  'mcq',
  'cq',
  'short',
  'broad',
  'fill',
  'tf',
  'matching',
  'math',
  'practical',
  'comprehension',
  'case_study',
  'diagram',
  'map',
  'grammar',
  'translation',
  'ordering',
  'assertion',
  'numeric',
  'programming',
  'custom',
];
export const DIFFICULTY_IDS = ['easy', 'medium', 'hard'];
export const QUESTIONS_PER_REQUEST = 50;
export const QUESTION_DATA_MAX = 30_000; // characters of JSON text for one question body
export const ANSWER_KEY_MAX = 20_000;

const jsonObjectText = (max) =>
  z
    .string()
    .min(2)
    .max(max)
    .refine((text) => {
      try {
        const value = JSON.parse(text);
        return value !== null && typeof value === 'object' && !Array.isArray(value);
      } catch {
        return false;
      }
    }, 'Must be a JSON object');

export const questionDraft = z
  .object({
    type: z.enum(QUESTION_TYPE_IDS),
    marks: z.number().finite().min(0).max(1000),
    difficulty: z.enum(DIFFICULTY_IDS).optional().default('medium'),
    tags: z
      .array(textSchema(50, { min: 1 }))
      .max(20)
      .optional()
      .default([]),
    searchText: longTextSchema(6000).optional().default(''),
    fingerprint: z
      .string()
      .max(80)
      .regex(/^[\w:.-]*$/, 'Not a fingerprint')
      .optional()
      .default(''),
    data: jsonObjectText(QUESTION_DATA_MAX),
    className: optionalText(120),
    group: optionalText(120),
    department: optionalText(120),
    subject: optionalText(120),
    chapter: optionalText(160),
    topic: optionalText(160),
    // the answer key lives in its own protected collection; it is an object whose shape depends on the type
    key: z
      .record(z.string(), z.unknown())
      .refine((key) => JSON.stringify(key).length <= ANSWER_KEY_MAX, 'Answer key is too large')
      .optional(),
  })
  .strict();

export const questionsCreateInput = z
  .object({
    institutionId: idSchema,
    questions: z.array(questionDraft).min(1).max(QUESTIONS_PER_REQUEST),
  })
  .strict();

// ---- papers
// The paper's `info` (heading fields), `design` (layout settings) and `sections` are the shapes the old client writes; they are free-form
// JSON that the browser's editor owns. The server does not pretend to know every layout option: it bounds them (size, depth, node count,
// no reserved Firestore key names) and checks the few fields that carry a decision (the template id, the logo address).
export const PAPER_SECTIONS_MAX = 40;
const RESERVED_KEY = /^__.*__$/; // Firestore reserves field names such as __name__ (this also covers __proto__)
function plainJson(value, state = { nodes: 0 }, depth = 0) {
  if (depth > 8 || (state.nodes += 1) > 4000) return false;
  if (Array.isArray(value)) return value.every((item) => plainJson(item, state, depth + 1));
  if (value !== null && typeof value === 'object')
    return Object.entries(value).every(
      ([key, item]) =>
        key.length > 0 && key.length <= 100 && !RESERVED_KEY.test(key) && plainJson(item, state, depth + 1),
    );
  return value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}
export const boundedObject = (maxChars) =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= maxChars, 'Too large')
    .refine((value) => plainJson(value), 'Unsupported structure');

export const paperCreateInput = z
  .object({
    institutionId: idSchema,
    title: textSchema(200, { min: 1 }),
    info: boundedObject(20_000)
      .refine(
        (info) =>
          info.logoUrl === undefined ||
          (typeof info.logoUrl === 'string' && /^(https?:\/\/.{1,2040})?$/i.test(info.logoUrl)),
        'The logo must be empty or an address starting with http:// or https://',
      )
      .optional()
      .default({}),
    design: boundedObject(30_000)
      .refine(
        (design) =>
          design.templateId === undefined ||
          (typeof design.templateId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(design.templateId)),
        'Not a template id',
      )
      .optional()
      .default({}),
    sections: z.array(boundedObject(10_000)).max(PAPER_SECTIONS_MAX).optional().default([]),
  })
  .strict();
