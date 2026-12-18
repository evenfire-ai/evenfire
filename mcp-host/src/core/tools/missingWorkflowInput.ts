/** The first required recipe field that the trigger inputs omit. */
export function missingRequiredWorkflowField(
  recipe: Record<string, unknown> | undefined,
  inputs: Record<string, unknown> | undefined
): string | null {
  if (!recipe) return null
  const names = requiredFieldNames(recipe)
  for (const name of names) {
    if (hasDefault(recipe, name)) continue
    const value = inputs?.[name]
    if (value === undefined || value === null || value === '') return name
  }
  return null
}

function requiredFieldNames(recipe: Record<string, unknown>): string[] {
  if (Array.isArray(recipe.inputs)) {
    return recipe.inputs.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      const record = item as Record<string, unknown>
      return record.required === true && typeof record.name === 'string' && record.name.trim()
        ? [record.name.trim()]
        : []
    })
  }
  const contract = recipe.inputContract
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return []
  const required = (contract as Record<string, unknown>).required
  if (!Array.isArray(required)) return []
  return required.flatMap(name => (typeof name === 'string' && name.trim() ? [name.trim()] : []))
}

function hasDefault(recipe: Record<string, unknown>, name: string): boolean {
  const contract = recipe.inputContract
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return false
  const properties = (contract as Record<string, unknown>).properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return false
  const property = (properties as Record<string, unknown>)[name]
  if (!property || typeof property !== 'object' || Array.isArray(property)) return false
  return 'default' in (property as Record<string, unknown>)
}
