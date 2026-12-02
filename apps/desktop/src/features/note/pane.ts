import { createContext, useContext } from "react";

/**
 * Whether this note is the one that answers the keyboard. Two notes can show side by side
 * (tabs open beside each other); only the side you last clicked takes ⌘F, ⌘E and the rest.
 */
export const ActivePane = createContext(true);

export const useActivePane = () => useContext(ActivePane);
