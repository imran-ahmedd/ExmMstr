// Which storage provider this server uses, decided by its settings (src/server/env.js). Returns null when none is set up: callers then
// answer "uploads are not available" instead of failing in some other way.
import { createCloudinaryProvider } from './cloudinary.js';

export function createUploadProvider(env) {
  const cloudinary = env.storage?.cloudinary;
  if (cloudinary?.configured) return createCloudinaryProvider(cloudinary);
  return null;
}
