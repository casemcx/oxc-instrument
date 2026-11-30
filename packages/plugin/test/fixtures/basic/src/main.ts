import { createApp, h } from 'vue'
import Counter from './Counter.vue'

createApp({ render: () => h(Counter, { mode: 'a', items: ['x'] }) }).mount('#app')
