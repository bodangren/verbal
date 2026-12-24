/**
 * The only variables that the slide renderer and its browser get. API keys and
 * each other variable stay in the process that starts the renderer. The server
 * and each script that starts the renderer read this one list.
 */
const RENDERER_ENVIRONMENT = Object.freeze([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "VERBAL_CHROME",
]);

/** The environment of a renderer child process. */
export function rendererEnvironment(source = process.env) {
  const environment = {};
  for (const name of RENDERER_ENVIRONMENT) {
    const value = source[name];
    if (value !== undefined) {
      environment[name] = value;
    }
  }
  return environment;
}

/** For a script that renders in its own process: call it before Remotion loads. */
export function restrictProcessEnvironment() {
  for (const name of Object.keys(process.env)) {
    if (!RENDERER_ENVIRONMENT.includes(name)) {
      delete process.env[name];
    }
  }
}
