import { createContext } from 'react'

/** Interactive visualizations display Markdown, but never launch an external action. */
export const LocalMarkdown = createContext(false)
