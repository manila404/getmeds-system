import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
// Dec 4, 2026: alerts are drawn by Sonner like Ovio's: top-centre, compact cards (src/lib/toast.jsx).
import { AppToaster } from './lib/toast.jsx'
import App from './App.jsx'
import { AuthProvider } from './context/AuthContext.jsx'
import { DebugProvider } from './context/DebugContext.jsx'
// Sep 2, 2026: mounted ABOVE the router on purpose. A Quick Sync / Full
// Resync has to keep being watched when you click to another tab — while the
// job id lived in the page's own useState, navigating away unmounted it and
// the pull only looked like it had stopped. See context/SyncJobsContext.jsx.
import { SyncJobsProvider } from './context/SyncJobsContext.jsx'
import './index.css'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
      // Oct 2, 2026: results count as fresh for 15s, so moving between pages
      // does not re-ask the server for what it just sent.
      staleTime: 15_000,
    },
  },
})

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <DebugProvider>
          <SyncJobsProvider>
            <App />
            <AppToaster />
          </SyncJobsProvider>
        </DebugProvider>
      </AuthProvider>
    </QueryClientProvider>
  </React.StrictMode>,
)
