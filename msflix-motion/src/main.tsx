import { render } from 'solid-js/web'
import App from './app/App'
import './app/app.css'

const root = document.getElementById('root')!
root.textContent = '' // render() do Solid acrescenta; remova o splash estático antes
render(() => <App />, root)
