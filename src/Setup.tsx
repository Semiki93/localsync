import { Download, ExternalLink } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Logo } from './ui.tsx'

export default function Setup() {
  const [hasApk, setHasApk] = useState(false)
  useEffect(() => {
    fetch('/localsync.apk', { method: 'HEAD' }).then((r) => setHasApk(r.status === 200), () => {})
  }, [])
  const secure = `https://${location.host}/`
  return (
    <main className="setup">
      <header className="brand">
        <Logo />
        LocalSync
      </header>
      <h1>Connect this phone to your PC</h1>
      {hasApk && (
        <>
          <p>The Android app sees your whole gallery and contacts, and keeps copying when the screen is off.</p>
          <div className="row">
            <a className="button primary" href="/localsync.apk" download>
              <Download aria-hidden="true" /> Download Android app
            </a>
            <a className="button" href={`localsync://pair?host=${location.host}`}>
              Open Android app
            </a>
          </div>
          <h2>Use the web version instead</h2>
        </>
      )}
      <p>
        Your PC makes its own security certificate. Install it once, and Chrome can trust the connection and add LocalSync to your home screen.
      </p>
      <ol className="steps">
        <li>
          <h2>Download the certificate</h2>
          <a className="button" href="/ca.crt" download>
            <Download aria-hidden="true" /> Download certificate
          </a>
        </li>
        <li>
          <h2>Install it in Android settings</h2>
          <p>
            Open Settings and search for <b>CA certificate</b>. Choose <b>Install anyway</b>, then pick <b>localsync-ca.crt</b>.
          </p>
          <p className="muted">It only works for private network addresses, never for public websites.</p>
        </li>
        <li>
          <h2>Open the app</h2>
          <a className="button primary" href={secure}>
            <ExternalLink aria-hidden="true" /> Open LocalSync
          </a>
        </li>
      </ol>
      <p className="muted">
        You can skip the certificate. Chrome will show a warning each time, and you will not be able to install the app.
      </p>
    </main>
  )
}
