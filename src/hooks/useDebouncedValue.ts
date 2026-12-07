import { useEffect, useState } from 'react';

/** Returns `value` once it has stopped changing for `delay` ms — for work too costly to run on every keystroke. */
export const useDebouncedValue = <T>(value: T, delay: number): T => {
  const [debounced, setDebounced] = useState(value);

  // A timer is imperative — it needs an effect (and its cleanup restarts the wait on every change).
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
};
