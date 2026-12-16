import { createContext, useContext, useEffect } from "react";

export const BookContext = createContext<{ title: string; volume: string; setVolume?: (v: string) => void }>({
  title: "",
  volume: "",
});
export function useCoverVolume(title?: string) {
  const { setVolume } = useBook();
  useEffect(() => {
    setVolume?.(title ?? "");
  }, [title, setVolume]);
}
export function useBook() {
  return useContext(BookContext);
}

export { rememberChapter, writingUrl } from "./chapterLinks";
