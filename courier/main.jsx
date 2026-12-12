import React from 'react';
import { createRoot } from 'react-dom/client';
import { StoreProvider } from '../src/lib/store.jsx';
import CourierApp from '../src/courier/CourierApp.jsx';
import '../src/index.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <StoreProvider>
      <CourierApp />
    </StoreProvider>
  </React.StrictMode>,
);
