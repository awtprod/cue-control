import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { startBridges } from './slots'
import { Controller } from './state/controller'
import { ControllerContext } from './state/hooks'
import './styles.css'

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('missing #root')
const root = createRoot(rootEl)

function fatal(message: string) {
  root.render(
    <div className="fatal" role="alert">
      <h1>Cue Control could not start</h1>
      <p>{message}</p>
    </div>,
  )
}

window.cue.invoke('show.get').then(
  (state) => {
    const controller = new Controller(window.cue, state)
    controller.connect()
    const stopBridges = startBridges()
    window.addEventListener('pagehide', stopBridges, { once: true })
    root.render(
      <StrictMode>
        <ControllerContext.Provider value={controller}>
          <App />
        </ControllerContext.Provider>
      </StrictMode>,
    )
  },
  (err: unknown) => fatal(err instanceof Error ? err.message : String(err)),
)
