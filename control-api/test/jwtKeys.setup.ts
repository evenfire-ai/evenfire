import { createJwtTestKeys, installJwtTestKeys } from './fixtures/jwtTestKeys.js'

// External REST imports this setup directly before loading the Control API router.
installJwtTestKeys(createJwtTestKeys())
