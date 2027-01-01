import { createContext, useContext } from "react";

// Only explicit navigation crosses workspaces. No copies of project, memory or identity data.
export const StudioContext = createContext<{
  tab:string;
  visit?:{ botId:string; room?:string };
  meet:(botId:string)=>void;
} | null>(null);
export const useStudio = () => useContext(StudioContext);
