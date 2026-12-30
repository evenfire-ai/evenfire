import { config } from '../../config.js'

export const RECIPE_NAMESPACES: readonly string[] = [config.sandboxNamespace] as const

export function isRecipeNamespaceAllowed(ns: string): boolean {
  return RECIPE_NAMESPACES.includes(ns)
}
