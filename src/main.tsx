import '@fontsource-variable/geist'
import './styles.css'
import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'

const PhoneApp = lazy(() => import('./phone/PhoneApp.tsx'))
const ConsoleApp = lazy(() => import('./console/ConsoleApp.tsx'))
const Setup = lazy(() => import('./Setup.tsx'))

// The PC opens the console over loopback. Phones start on plain HTTP and continue on HTTPS.
const onPc = location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname)
const App = onPc ? ConsoleApp : location.protocol === 'https:' ? PhoneApp : Setup

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense>
      <App />
    </Suspense>
  </StrictMode>,
)
