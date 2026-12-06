import { TopBar } from "./components/layout/TopBar";

export function App() {
  return (
    <main className="pointer-events-none flex h-full w-full flex-col items-start bg-transparent">
      <TopBar />
    </main>
  );
}

export default App;
