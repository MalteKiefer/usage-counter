import { createContext, useContext, useLayoutEffect, useRef } from 'react';

// Detail views share the dialog title and its single back button.
export const SettingsDetail = createContext(null);

export function useSettingsDetail(title, onBack) {
  const setDetail = useContext(SettingsDetail);
  const back = useRef(onBack);
  useLayoutEffect(() => { back.current = onBack; }, [onBack]);
  useLayoutEffect(() => {
    if (!title || !setDetail) return;
    setDetail({ title, back: () => back.current() });
    return () => setDetail(null);
  }, [setDetail, title]);
}
