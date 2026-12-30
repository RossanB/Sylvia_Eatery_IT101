const photos: Record<string, string> = {
  "Lucky Me Pancit Canton Original": "/demo-products/lucky-me-original.png",
  "Argentina Corned Beef 150g": "/demo-products/argentina-corned-beef-150g.png",
  "Mega Sardines in Tomato Sauce 155g": "/demo-products/mega-sardines-155g.png",
  "Piattos Cheese 40g": "/demo-products/piattos-cheese-40g.png",
  "Datu Puti Vinegar 1L": "/demo-products/datu-puti-vinegar-1l.png",
  "Nissin Cup Noodles Seafood 40g": "/demo-products/nissin-cup-noodles-seafood-40g.png",
  "Century Tuna Flakes 155g": "/demo-products/century-tuna-flakes-155g.png"
};

export function demoProductPhoto(name: string): string | null {
  return photos[name] ?? null;
}
