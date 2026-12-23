import '@fontsource-variable/geist'
import './themes.css'
import './styles.css'
import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { watchAppearance } from './Appearance.tsx'

const PhoneApp = lazy(() => import('./phone/PhoneApp.tsx'))
const ConsoleApp = lazy(() => import('./console/ConsoleApp.tsx'))
const Setup = lazy(() => import('./Setup.tsx'))

// The PC opens the console over loopback. Phones start on plain HTTP and continue on HTTPS.
// The code leads to /get, which is the download page even when the browser switches to HTTPS by itself.
const onPc = location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname)
const App = onPc ? ConsoleApp : location.protocol === 'https:' && location.pathname !== '/get' ? PhoneApp : Setup

watchAppearance()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense>
      <App />
    </Suspense>
  </StrictMode>,
)
