const BENIGN_MEDIAPIPE_INFO = /^INFO:\s*Created TensorFlow Lite/i;

let activeDepth = 0;
let originalConsoleError: typeof console.error | null = null;

function enterFilter(): void {
  if (typeof console === "undefined") return;
  if (activeDepth === 0) {
    originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (BENIGN_MEDIAPIPE_INFO.test(first.trim())) {
        console.info(...args);
        return;
      }
      originalConsoleError?.apply(console, args);
    };
  }
  activeDepth += 1;
}

function exitFilter(): void {
  if (activeDepth <= 0) return;
  activeDepth -= 1;
  if (activeDepth === 0 && originalConsoleError) {
    console.error = originalConsoleError;
    originalConsoleError = null;
  }
}

/**
 * MediaPipe's Emscripten WASM runtime routes benign TFLite `INFO:` messages
 * (e.g. "INFO: Created TensorFlow Lite XNNPACK delegate for CPU.") through
 * `console.error`, which triggers Next.js 16's dev error overlay.
 * This helper reroutes ONLY those benign `INFO:` lines to `console.info`
 * while preserving all genuine errors untouched.
 */
export function runWithQuietMediaPipeInfo<T>(fn: () => T): T {
  enterFilter();
  try {
    return fn();
  } finally {
    exitFilter();
  }
}

export async function runAsyncWithQuietMediaPipeInfo<T>(
  fn: () => Promise<T>,
): Promise<T> {
  enterFilter();
  try {
    return await fn();
  } finally {
    exitFilter();
  }
}
