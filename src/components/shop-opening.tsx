export function ShopOpening({ message }: { message: string }) {
  return (
    <div className="eatery shop-opening" role="status">
      <div aria-hidden="true" className="shop-logo">
        <span /><span /><span />
      </div>
      <h1>Welcome to Sylvia’s</h1>
      <p>{message}</p>
    </div>
  );
}
