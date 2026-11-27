// Values in a rules test case that only the Firebase SDK (or the server) can make: the server's clock, a Timestamp.
// A case describes them as plain sentinel objects so that the case table stays pure data; whoever sends the case turns them into the
// real thing with resolveSentinels(): the emulator runner with the SDK's FieldValue/Timestamp, the offline interpreter with its own
// timestamp type.
export const SERVER_TIME = { __sentinel: 'serverTimestamp' };
export const timestamp = (millis) => ({ __sentinel: 'timestamp', millis });

/** Deep-copies `value`, replacing sentinels with what `sdk` makes: { serverTimestamp(), timestampFromMillis(ms) }. */
export function resolveSentinels(value, sdk) {
  if (Array.isArray(value)) return value.map((item) => resolveSentinels(item, sdk));
  if (value && typeof value === 'object') {
    if (value.__sentinel === 'serverTimestamp') return sdk.serverTimestamp();
    if (value.__sentinel === 'timestamp') return sdk.timestampFromMillis(value.millis);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveSentinels(item, sdk)]));
  }
  return value;
}

/** True when the value (any depth) holds a sentinel. */
export const hasSentinel = (value) =>
  Array.isArray(value)
    ? value.some(hasSentinel)
    : !!value &&
      typeof value === 'object' &&
      (value.__sentinel !== undefined || Object.values(value).some(hasSentinel));
