import fs from 'fs';
import readline from 'readline';

const rl = readline.createInterface({
  input: fs.createReadStream('C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf/.system_generated/logs/transcript_full.jsonl')
});

rl.on('line', (line) => {
  if (line.includes('"step_index":68798')) {
    const obj = JSON.parse(line);
    fs.writeFileSync('C:/Users/ACER/.gemini/antigravity/brain/1241dc0c-7408-4fd9-a703-c7c0d9706ebf/step_68798_engines.txt', obj.content);
    console.log('Saved step 68798');
    process.exit(0);
  }
});
