import React, { useState } from 'react';
import { StoreProvider } from './lib/store.jsx';
import Landing from './components/Landing.jsx';
import Dashboard from './components/Dashboard.jsx';

export default function App() {
  const [view, setView] = useState('landing');
  return (
    <StoreProvider>
      {view === 'landing'
        ? <Landing goDemo={() => { setView('demo'); window.scrollTo(0,0); }}/>
        : <Dashboard goHome={() => { setView('landing'); window.scrollTo(0,0); }}/>}
    </StoreProvider>
  );
}
