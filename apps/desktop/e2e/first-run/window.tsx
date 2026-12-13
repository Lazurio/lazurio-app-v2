// The test window's ordinary content, before and after the first sign-in.
import { createRoot } from "react-dom/client";
import { AgentDesktopWindow } from "../../src/ui/AgentDesktopWindow.tsx";
import "../../src/ui/styles.css";

const root = document.getElementById("root");
if (root !== null) createRoot(root).render(<AgentDesktopWindow />);
