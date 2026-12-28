// Netlify: zaplanowane zbieranie numerów taborowych co 15 minut,
// żeby lista widzianych pojazdów rosła także wtedy, gdy nikt nie korzysta z aplikacji.
import { liveVehicles, rememberSeen } from "./vehicles.mjs";

export default async () => {
  const { vehicles } = await liveVehicles();
  await rememberSeen(vehicles);
};

export const config = { schedule: "*/15 * * * *" };
