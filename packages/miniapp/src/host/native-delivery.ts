/**
 * Explicit W3C Permissions-Policy `allow` attribute disabling all default-`*` and sensitive browser
 * features on miniapp iframes (empty `allow=""` does not disable `*`-default features).
 */
export const MINIAPP_IFRAME_ALLOW =
  "accelerometer 'none'; autoplay 'none'; bluetooth 'none'; browsing-topics 'none'; camera 'none'; clipboard-read 'none'; clipboard-write 'none'; compute-pressure 'none'; display-capture 'none'; encrypted-media 'none'; fullscreen 'none'; gamepad 'none'; geolocation 'none'; gyroscope 'none'; hid 'none'; identity-credentials-get 'none'; idle-detection 'none'; local-fonts 'none'; magnetometer 'none'; microphone 'none'; midi 'none'; payment 'none'; picture-in-picture 'none'; publickey-credentials-create 'none'; publickey-credentials-get 'none'; screen-wake-lock 'none'; serial 'none'; storage-access 'none'; usb 'none'; web-share 'none'; window-management 'none'; xr-spatial-tracking 'none'" as const;

const escapeJsString = (value: string): string =>
  JSON.stringify(value)
    .replaceAll("<", String.raw`\u003c`)
    .replaceAll("\u2028", String.raw`\u2028`)
    .replaceAll("\u2029", String.raw`\u2029`);

/**
 * Canonical native WebView delivery script: verifies `window.location.origin === targetOrigin`
 * before dispatching a `MessageEvent` with `source === null` (matching the SDK native check).
 */
export function buildNativeDeliveryScript(encoded: string, targetOrigin: string): string {
  const safeData = escapeJsString(encoded);
  const safeOrigin = escapeJsString(targetOrigin);
  return `(function(){if(window.location.origin===${safeOrigin}){window.dispatchEvent(new MessageEvent("message",{data:${safeData},origin:${safeOrigin}}));}})();true;`;
}
