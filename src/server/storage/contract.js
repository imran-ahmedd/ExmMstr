// What every storage provider must hand back, checked before a ticket reaches the browser (and in the tests of every provider).
//
// A provider turns "this member may upload this file" into a TICKET: everything the browser needs to send the bytes straight to the
// provider, so file bytes never pass through our server (free serverless plans cap request bodies far below an attachment). Files are
// never kept in Firebase's file storage; Firestore holds only metadata about them (Phase 6).
//
//   provider = {
//     name: string,
//     keyPrefix: string,                       // the first part of every key this provider is given (its folder)
//     createUploadTicket({ key, contentType, maxBytes, now }) -> ticket,
//   }
//   ticket = {
//     provider: string,
//     method: 'POST',                          // multipart/form-data
//     url: 'https://...',
//     fields: { [name]: string },              // every entry is sent as a form field, in this order, BEFORE the file
//     fileField: string,                       // the form field that carries the file
//     key: string,                             // where the file will live at the provider
//     expiresAt: number,                       // epoch ms: the provider stops accepting the ticket
//     constraints: { contentType, maxBytes },  // ADVICE for the browser. The provider does not enforce it; confirming what
//   }                                          // actually arrived (real type and size) is Phase 6's completion step.
import { isValidKey } from './keys.js';

// A field named like this is almost certainly a mistake that would hand a secret to the browser.
const SECRETISH = /secret|password|passphrase|private/i;

export function assertTicketShape(ticket) {
  const fail = (what) => {
    throw new TypeError(`Invalid upload ticket: ${what}`);
  };
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) fail('the ticket must be an object');
  if (typeof ticket.provider !== 'string' || !ticket.provider) fail('provider must be a name');
  if (ticket.method !== 'POST') fail('method must be POST');
  if (typeof ticket.url !== 'string' || !ticket.url.startsWith('https://')) fail('url must start with https://');
  try {
    new URL(ticket.url);
  } catch {
    fail('url is not an address');
  }
  const fields = ticket.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail('fields must be an object');
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string') fail(`fields.${name} must be a string`);
    if (SECRETISH.test(name)) fail(`the field name "${name}" looks like a secret and must not be sent to the browser`);
  }
  if (typeof ticket.fileField !== 'string' || !ticket.fileField || ticket.fileField in fields)
    fail('fileField must be a name that is not one of the fields');
  if (!isValidKey(ticket.key)) fail('key is not a valid object key');
  if (!Number.isInteger(ticket.expiresAt)) fail('expiresAt must be a whole number of milliseconds');
  const c = ticket.constraints;
  if (!c || typeof c.contentType !== 'string' || !c.contentType || !Number.isInteger(c.maxBytes) || c.maxBytes <= 0)
    fail('constraints need a contentType and a positive maxBytes');
  return ticket;
}
