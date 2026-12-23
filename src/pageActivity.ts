import {createContext,useContext} from 'react';

// Keep the editor mounted, while expensive page reads can pause when it is hidden.
export const PageActivity=createContext(true);
export const usePageActivity=()=>useContext(PageActivity);
