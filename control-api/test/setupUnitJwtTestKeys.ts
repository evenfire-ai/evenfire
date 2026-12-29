import { inject } from 'vitest'
import { installJwtTestKeys } from './fixtures/jwtTestKeys.js'

installJwtTestKeys(inject('controlApiUnitJwtTestKeys'))
