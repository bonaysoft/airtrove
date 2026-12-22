export function reuseDigests<Algorithm extends string>(request: {
  algorithms: readonly Algorithm[]
  confirmOnly?: readonly Algorithm[]
}): Algorithm[] {
  return request.algorithms.filter((algorithm) => !request.confirmOnly?.includes(algorithm))
}
