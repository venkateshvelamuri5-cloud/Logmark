const fs = require('fs');

(async () => {
  try {
    const pngToIco = (await import('png-to-ico')).default;
    const buf = await pngToIco('icon.png');
    fs.writeFileSync('icon.ico', buf);
    console.log('Successfully converted icon.png to icon.ico');
  } catch (err) {
    console.error('Error converting png to ico:', err);
  }
})();
