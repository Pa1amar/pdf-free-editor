import { CircleAlert, Info, Lock } from "lucide-react";
import { useState } from "react";
import { set, useStore } from "./store";

export function PasswordDialog() {
  const prompt = useStore((s) => s.passwordPrompt);
  const [value, setValue] = useState("");
  if (!prompt) return null;

  const finish = (password: string | null) => {
    set({ passwordPrompt: null });
    setValue("");
    prompt.resolve(password);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
      <form
        className="w-80 rounded-xl bg-white p-5 shadow-2xl"
        onSubmit={(e) => {
          e.preventDefault();
          finish(value);
        }}
      >
        <div className="mb-3 flex items-center gap-2 font-semibold text-zinc-800">
          <Lock size={18} /> Файл защищён паролем
        </div>
        {prompt.wrong && <p className="mb-2 text-sm text-red-600">Неверный пароль, попробуйте ещё раз.</p>}
        <input
          autoFocus
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Пароль"
          className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={() => finish(null)} className="rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100">
            Отмена
          </button>
          <button type="submit" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
            Открыть
          </button>
        </div>
      </form>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-10 z-50 flex flex-col items-center gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`flex max-w-lg items-start gap-2 rounded-lg px-4 py-2.5 text-sm shadow-lg ${
            t.kind === "error" ? "bg-red-600 text-white" : "bg-zinc-800 text-white"
          }`}
        >
          {t.kind === "error" ? <CircleAlert size={18} className="mt-px shrink-0" /> : <Info size={18} className="mt-px shrink-0" />}
          {t.message}
        </div>
      ))}
    </div>
  );
}
