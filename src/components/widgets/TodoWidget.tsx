import { useRef, useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Plus, Trash2 } from "lucide-react";
import { useClampedPopoverOffset } from "../../hooks/useClampedPopoverOffset";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { TodoItem } from "../../types/dashboard";
import { BENTO_SPRING, useBentoTheme } from "../layout/BentoPill";

const INITIAL_TODOS: TodoItem[] = [
  {
    id: "todo-1",
    text: "Review Bento stadium dock layout",
    completed: true,
    createdAt: 1,
  },
  {
    id: "todo-2",
    text: "Verify transparent click-through bounds",
    completed: true,
    createdAt: 2,
  },
  {
    id: "todo-3",
    text: "Wire SMTC media listener",
    completed: false,
    createdAt: 3,
  },
  {
    id: "todo-4",
    text: "Connect Open-Meteo weather API",
    completed: false,
    createdAt: 4,
  },
  {
    id: "todo-5",
    text: "Implement Win32 DesktopPinned mode",
    completed: false,
    createdAt: 5,
  },
];

interface TodoWidgetProps {
  isOpen: boolean;
  onToggle: () => void;
}

export function TodoWidget({ isOpen, onToggle }: TodoWidgetProps) {
  const { tokens } = useBentoTheme();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverShiftX = useClampedPopoverOffset({
    isOpen,
    anchorRef,
    popoverRef,
    align: "center",
  });
  const [todos, setTodos] = useLocalStorage<TodoItem[]>(
    "desktop-widget:todos",
    INITIAL_TODOS,
  );
  const [draft, setDraft] = useState("");

  const completedCount = todos.filter((item) => item.completed).length;
  const remainingCount = todos.length - completedCount;
  const hasCompleted = completedCount > 0;
  const previewIndicators = todos.slice(0, 3);

  const handleAdd = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) {
      return;
    }
    const nextItem: TodoItem = {
      id: `todo-${Date.now()}`,
      text: trimmed,
      completed: false,
      createdAt: Date.now(),
    };
    setTodos((prev) => [nextItem, ...prev]);
    setDraft("");
  };

  const toggleTodo = (id: string) => {
    setTodos((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, completed: !item.completed } : item,
      ),
    );
  };

  const removeTodo = (id: string) => {
    setTodos((prev) => prev.filter((item) => item.id !== id));
  };

  const clearCompleted = () => {
    setTodos((prev) => prev.filter((item) => !item.completed));
  };

  return (
    <div ref={anchorRef} className={`relative shrink-0 ${isOpen ? "z-50" : "z-30"}`}>
      <motion.button
        type="button"
        whileHover={{ y: -1, scale: 1.01 }}
        whileTap={{ scale: 0.985 }}
        transition={BENTO_SPRING}
        onClick={onToggle}
        aria-expanded={isOpen}
        className={`${tokens.nestedCapsule} flex cursor-pointer items-center gap-2.5 text-zinc-100 ${
          isOpen ? tokens.nestedCapsuleActive : ""
        }`}
      >
        <div
          aria-hidden="true"
          className="flex flex-col justify-center gap-[3px]"
        >
          {(previewIndicators.length > 0
            ? previewIndicators
            : [{ id: "empty-0", completed: false }]
          ).map((item) => (
            <span key={item.id} className="flex items-center gap-1">
              <span
                className={`h-1.5 w-1.5 rounded-[2px] border ${
                  item.completed
                    ? "border-violet-400 bg-violet-400"
                    : "border-zinc-400/70 bg-transparent"
                }`}
              />
              <span
                className={`h-[2px] w-2.5 rounded-full ${
                  item.completed ? "bg-white/25" : "bg-white/60"
                }`}
              />
            </span>
          ))}
        </div>

        <span className="text-xs font-semibold tracking-wider uppercase tabular-nums text-white">
          TO-DO{" "}
          <span className={tokens.mutedText}>
            ({completedCount}/{todos.length})
          </span>
        </span>
      </motion.button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            ref={popoverRef}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={BENTO_SPRING}
            style={{ left: `calc(50% + ${popoverShiftX}px)` }}
            className={`${tokens.popover} pointer-events-auto absolute top-[calc(100%+14px)] z-50 w-80 max-w-[calc(100vw-24px)] -translate-x-1/2 p-4 text-zinc-100`}
          >
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold tracking-wide text-white">
                  Daily Checklist
                </span>
                <span className="rounded-full bg-violet-400/20 px-2 py-0.5 text-[10px] font-semibold text-violet-200">
                  {remainingCount} left
                </span>
              </div>
              {hasCompleted && (
                <button
                  type="button"
                  onClick={clearCompleted}
                  className={`cursor-pointer text-[11px] font-medium transition-colors hover:text-white ${tokens.mutedText}`}
                >
                  Clear done
                </button>
              )}
            </div>

            <form onSubmit={handleAdd} className="mb-3 flex items-center gap-2">
              <input
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Add a task..."
                className={`h-8 flex-1 rounded-xl border px-3 text-xs focus:outline-none ${tokens.input}`}
              />
              <button
                type="submit"
                aria-label="Add task"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-violet-500/80 text-white transition-colors hover:bg-violet-500"
              >
                <Plus className="h-4 w-4" />
              </button>
            </form>

            <div className="bento-scroll flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-0.5">
              {todos.length === 0 ? (
                <p className={`py-6 text-center text-xs ${tokens.mutedText}`}>
                  All caught up for today.
                </p>
              ) : (
                todos.map((item) => (
                  <motion.div
                    key={item.id}
                    layout
                    className="group flex items-center gap-2.5 rounded-2xl border border-transparent px-2.5 py-2 transition-colors hover:border-white/10 hover:bg-white/10"
                  >
                    <button
                      type="button"
                      onClick={() => toggleTodo(item.id)}
                      aria-label={
                        item.completed ? "Mark incomplete" : "Mark complete"
                      }
                      className={`flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-colors ${
                        item.completed
                          ? "border-violet-400 bg-violet-500 text-white"
                          : "border-white/30 bg-transparent hover:border-white/60"
                      }`}
                    >
                      {item.completed && <Check className="h-3 w-3" />}
                    </button>

                    <span
                      onClick={() => toggleTodo(item.id)}
                      className={`flex-1 cursor-pointer text-xs leading-snug transition-colors ${
                        item.completed
                          ? `${tokens.mutedText} line-through`
                          : "text-white"
                      }`}
                    >
                      {item.text}
                    </span>

                    <button
                      type="button"
                      onClick={() => removeTodo(item.id)}
                      aria-label="Delete task"
                      className={`cursor-pointer opacity-0 transition-opacity hover:text-rose-400 group-hover:opacity-100 ${tokens.mutedText}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </motion.div>
                ))
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
