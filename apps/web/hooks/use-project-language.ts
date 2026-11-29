import { useRef, useState } from "react";
import type { ProjectLanguage } from "@verbal/core/project-db";
import { setProjectLanguage } from "../lib/api-client";

export function useProjectLanguage() {
  const rootRef = useRef("");
  const requestRef = useRef(0);
  const [language, setLanguage] = useState<ProjectLanguage | null | undefined>();
  const [error, setError] = useState<string | null>(null);

  function selectRoot(root: string) {
    rootRef.current = root;
    requestRef.current += 1;
    setLanguage(undefined);
    setError(null);
  }

  function load(root: string, value: ProjectLanguage | null) {
    if (rootRef.current !== root) return;
    setLanguage(value);
    setError(null);
  }

  function failLoad(root: string) {
    if (rootRef.current !== root) return;
    setLanguage(undefined);
    setError("Could not load the spoken language. Try again.");
  }

  function isCurrent(root: string) {
    return rootRef.current === root;
  }

  async function save(next: ProjectLanguage): Promise<boolean> {
    const root = rootRef.current;
    const request = ++requestRef.current;
    let result: { language: ProjectLanguage };
    try {
      result = await setProjectLanguage(root, next);
    } catch (cause) {
      if (rootRef.current !== root || requestRef.current !== request) return false;
      throw cause;
    }
    if (rootRef.current !== root || requestRef.current !== request) return false;
    setLanguage(result.language);
    setError(null);
    return true;
  }

  return { language, error, selectRoot, load, failLoad, isCurrent, save };
}
