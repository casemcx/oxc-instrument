<script setup lang="ts">
import { ref } from 'vue'
import { nextCount } from './helper'

const props = defineProps<{ initial?: number }>()
const count = ref(props.initial ?? 0)

function increment() {
  count.value = nextCount(count.value)
}
</script>

<template>
  <button type="button" @click="increment">{{ count }}</button>
</template>
