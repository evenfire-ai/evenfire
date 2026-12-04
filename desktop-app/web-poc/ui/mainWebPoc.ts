import './web-poc.css'
import { installWebBffBridge } from './webBffBridge'

installWebBffBridge()

// Mount the unmodified canonical `desktop-app/ui/src/main.tsx` React 19 app!
void import('../../ui/src/main')
