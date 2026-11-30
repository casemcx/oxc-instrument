<script setup lang="ts">
import { ref } from 'vue'

const props = defineProps<{ mode: string; items: string[] }>()
const count = ref(0)

function inc(step: number) {
  if (step > 0) {
    count.value += step
  }
}
</script>

<template>
  <div class="counter">
    <p v-if="props.mode === 'a'">A</p>
    <p v-else-if="props.mode === 'b'">B</p>
    <p v-else>C</p>
    <span :class="count > 1 && 'big'">{{ count > 0 ? 'pos' : 'zero' }}</span>
    <ul>
      <li v-for="item in props.items" :key="item">{{ item }}</li>
    </ul>
    <button @click="inc(1)">+</button>
    <button @click="count = 0">reset</button>
  </div>
</template>
