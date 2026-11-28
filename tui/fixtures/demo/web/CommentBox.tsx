import { useState } from "react";

export function CommentBox({ onSend, line }: { onSend: (text: string) => void; line: number }) {
  const [text, setText] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onSend(text);
      }}
    >
      <label htmlFor="comment">Line {line}</label>
      <textarea id="comment" value={text} onChange={(e) => setText(e.target.value)} />
      <button type="submit" disabled={!text.trim()}>
        Send
      </button>
    </form>
  );
}
