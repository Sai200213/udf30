declare const __APP_BUILD_DATE__: string | undefined;

export const APP_VERSION = 'v1.0.56';
export const APP_BUILD_DATE = (typeof __APP_BUILD_DATE__ !== 'undefined' && __APP_BUILD_DATE__) ? __APP_BUILD_DATE__ : '2026.12.26';
export const APP_BUILD_TIMESTAMP = Date.now();

