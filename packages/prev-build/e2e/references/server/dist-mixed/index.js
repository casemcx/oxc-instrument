"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.greet = greet;
const references_shared_1 = require("@prev-build-e2e/references-shared");
function greet(name) {
    return { message: (0, references_shared_1.formatGreeting)(name) };
}
