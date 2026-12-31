// Minimal glob matcher (supports *, ** and ?) to avoid adding a dependency.

export function matchGlob(pattern: string, filePath: string): boolean {
  let re = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'; // '**/': any number of leading segments, or none
          i += 3;
        } else {
          re += '.*'; // '**': crosses '/'
          i += 2;
        }
      } else {
        re += '[^/]*'; // '*': within one segment
        i += 1;
      }
    } else if (c === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += (c as string).replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${re}$`).test(filePath);
}

export function globsOverlap(a: string, b: string): boolean {
  return a === b || matchGlob(a, b) || matchGlob(b, a);
}
